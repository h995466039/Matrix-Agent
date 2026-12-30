import fs from 'node:fs'
import path from 'node:path'
import type { ChildProcess } from 'node:child_process'
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify'
import crossSpawn from 'cross-spawn'
import { z } from 'zod'
import type { RelayDatabase } from '../db.js'
import type { EventBus } from '../events.js'
import { ApiError, notFound, type ErrorCode } from '../errors.js'
import { redactRuntimeText } from '../logs.js'
import { sanitizeChildProcessEnv, terminateProcessTree } from '../process.js'
import { makeId, nowIso, parseJson } from '../util.js'
import { ok, parseWith } from '../routes/helpers.js'
import type { RelayServices } from '../routes/types.js'
import type {
  StudioInput,
  StudioReceipt,
  StudioSelectedTarget,
  StudioSessionPermissionMode,
} from '../types/studio.js'
import { withStudioIdempotency, requireStudioConversationRow } from './http.js'
import { enabledStudioTargetCondition, productionTaskTarget, seedStudioCatalog } from './catalog.js'
import { conversationProject } from './conversation-worktree.js'
import {
  computeRruleNextRunAt,
  deriveRruleDisplayAt,
  isValidRruleStart,
  parseRruleText,
} from './schedule-rrule.js'
import {
  isStudioSessionPermissionMode,
  setStudioSessionPermission,
} from './session-permission.js'
import type { StudioService } from './service.js'
import type { WorkConversationService } from '../work-conversation/service.js'
import {
  isStudioDaemonProcess,
  StudioAutomationDaemonController,
  type ResidentDaemonStatus,
} from './automation-daemon.js'

// ---------------------------------------------------------------------------
// Schema
// ---------------------------------------------------------------------------

export function ensureStudioWorkflowSchema(db: RelayDatabase): void {
  db.exec(`
CREATE TABLE IF NOT EXISTS studio_workflows (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  owner_json TEXT NOT NULL,
  space_id TEXT,
  project_ids_json TEXT NOT NULL DEFAULT '[]',
  goal TEXT,
  steps_json TEXT NOT NULL,
  version INTEGER NOT NULL DEFAULT 1,
  state TEXT NOT NULL DEFAULT 'ready',
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_studio_workflows_updated ON studio_workflows(updated_at DESC);

CREATE TABLE IF NOT EXISTS studio_workflow_runs (
  id TEXT PRIMARY KEY,
  workflow_id TEXT,
  conversation_id TEXT NOT NULL,
  goal TEXT NOT NULL DEFAULT '',
  space_id TEXT,
  space_version INTEGER,
  definition_version INTEGER,
  scope_json TEXT NOT NULL DEFAULT '{}',
  workers_json TEXT NOT NULL DEFAULT '{}',
  approval TEXT NOT NULL DEFAULT 'auto',
  execute INTEGER NOT NULL DEFAULT 0,
  preview INTEGER NOT NULL DEFAULT 0,
  preview_reason TEXT,
  state TEXT NOT NULL,
  revision INTEGER NOT NULL DEFAULT 1,
  steps_json TEXT NOT NULL DEFAULT '[]',
  summary TEXT,
  error TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  started_at TEXT,
  ended_at TEXT
);
CREATE INDEX IF NOT EXISTS idx_studio_workflow_runs_workflow ON studio_workflow_runs(workflow_id, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_studio_workflow_runs_conversation ON studio_workflow_runs(conversation_id, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_studio_workflow_runs_state ON studio_workflow_runs(state);

CREATE TABLE IF NOT EXISTS studio_workflow_run_events (
  run_id TEXT NOT NULL,
  seq INTEGER NOT NULL,
  revision INTEGER NOT NULL,
  kind TEXT NOT NULL,
  step_id TEXT,
  attempt_id TEXT,
  time TEXT NOT NULL,
  text TEXT NOT NULL,
  PRIMARY KEY (run_id, seq)
);

CREATE TABLE IF NOT EXISTS studio_automations (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  owner_json TEXT NOT NULL,
  space_id TEXT,
  project_ids_json TEXT NOT NULL DEFAULT '[]',
  instruction TEXT NOT NULL,
  schedule TEXT NOT NULL,
  at_time TEXT NOT NULL,
  weekday INTEGER,
  rrule TEXT,
  dtstart TEXT,
  time_zone TEXT NOT NULL,
  enabled INTEGER NOT NULL DEFAULT 1,
  precheck_json TEXT,
  timeout_sec INTEGER NOT NULL DEFAULT 60,
  reuse INTEGER NOT NULL DEFAULT 0,
  retry_max INTEGER NOT NULL DEFAULT 0,
  retry_backoff_sec INTEGER NOT NULL DEFAULT 60,
  session_permission TEXT,
  ssh_json TEXT,
  version INTEGER NOT NULL DEFAULT 1,
  next_run_at TEXT,
  last_run_at TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_studio_automations_due ON studio_automations(enabled, next_run_at);
CREATE INDEX IF NOT EXISTS idx_studio_automations_updated ON studio_automations(updated_at DESC);

CREATE TABLE IF NOT EXISTS studio_automation_runs (
  id TEXT PRIMARY KEY,
  automation_id TEXT NOT NULL,
  definition_version INTEGER NOT NULL,
  trigger TEXT NOT NULL,
  scheduled_at TEXT NOT NULL,
  state TEXT NOT NULL,
  precheck_result_json TEXT,
  conversation_id TEXT,
  turn_id TEXT,
  input_id TEXT,
  scheduler_kind TEXT,
  scheduler_generation_id TEXT,
  preview INTEGER NOT NULL DEFAULT 0,
  reused INTEGER NOT NULL DEFAULT 0,
  retry_attempt INTEGER NOT NULL DEFAULT 0,
  retry_of_run_id TEXT,
  error TEXT,
  owner_json TEXT NOT NULL DEFAULT '{}',
  project_ids_json TEXT NOT NULL DEFAULT '[]',
  space_id TEXT,
  started_at TEXT NOT NULL,
  ended_at TEXT,
  ssh_task_id TEXT,
  cancel_requested_at TEXT,
  approval_required INTEGER NOT NULL DEFAULT 0,
  approval_decided_at TEXT,
  approval_reason TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  UNIQUE(automation_id, scheduled_at)
);
CREATE INDEX IF NOT EXISTS idx_studio_automation_runs_automation ON studio_automation_runs(automation_id, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_studio_automation_runs_conversation ON studio_automation_runs(conversation_id);
`)

  // Existing databases created before the preview/scheduler linkage columns.
  const columns: Array<[string, string, string]> = [
    ['studio_workflow_runs', 'preview', 'INTEGER NOT NULL DEFAULT 0'],
    ['studio_workflow_runs', 'preview_reason', 'TEXT'],
    ['studio_automation_runs', 'input_id', 'TEXT'],
    ['studio_automation_runs', 'scheduler_kind', 'TEXT'],
    ['studio_automation_runs', 'scheduler_generation_id', 'TEXT'],
    ['studio_automation_runs', 'preview', 'INTEGER NOT NULL DEFAULT 0'],
    ['studio_automations', 'session_permission', 'TEXT'],
    ['studio_automations', 'retry_max', 'INTEGER NOT NULL DEFAULT 0'],
    ['studio_automations', 'retry_backoff_sec', 'INTEGER NOT NULL DEFAULT 60'],
    ['studio_automations', 'rrule', 'TEXT'],
    ['studio_automations', 'dtstart', 'TEXT'],
    ['studio_automation_runs', 'retry_attempt', 'INTEGER NOT NULL DEFAULT 0'],
    ['studio_automation_runs', 'retry_of_run_id', 'TEXT'],
    ['studio_automations', 'ssh_json', 'TEXT'],
    ['studio_automation_runs', 'ssh_task_id', 'TEXT'],
    ['studio_automation_runs', 'cancel_requested_at', 'TEXT'],
    ['studio_automation_runs', 'approval_required', 'INTEGER NOT NULL DEFAULT 0'],
    ['studio_automation_runs', 'approval_decided_at', 'TEXT'],
    ['studio_automation_runs', 'approval_reason', 'TEXT'],
  ]
  for (const [table, column, definition] of columns) {
    const existing = db
      .prepare(`SELECT 1 AS found FROM pragma_table_info('${table}') WHERE name = ?`)
      .get(column) as { found: number } | undefined
    if (!existing) {
      db.exec(`ALTER TABLE ${table} ADD COLUMN ${column} ${definition}`)
    }
  }
  // At most one automatic retry run can be scheduled from any failed run.
  db.exec(`
CREATE UNIQUE INDEX IF NOT EXISTS idx_studio_automation_runs_retry_of
  ON studio_automation_runs(retry_of_run_id) WHERE retry_of_run_id IS NOT NULL;
`)
}

// ---------------------------------------------------------------------------
// Shared types & constants
// ---------------------------------------------------------------------------

const WORKFLOW_GRAPH_INVALID = 'WORKFLOW_GRAPH_INVALID' as ErrorCode
const ACTIVE_RUN_STATES = ['planning', 'queued', 'running', 'paused', 'waiting_decision', 'waiting_reply'] as const
const TERMINAL_RUN_STATES = new Set(['completed', 'stopped', 'failed', 'rejected', 'canceled'])
const WORKFLOW_PREVIEW_REASON =
  '本次预演仅生成计划，未派发任务。'
const PRECHECK_MAX_OUTPUT_BYTES = 64 * 1024
const PRECHECK_MIN_TIMEOUT_SEC = 1
const PRECHECK_MAX_TIMEOUT_SEC = 3600

type TargetKind = 'model' | 'engine' | 'agent' | 'bot' | 'team'

interface TargetKey {
  kind: TargetKind
  id: string
  version: number
}

interface TargetRow {
  id: string
  kind: TargetKind
  version: number
  name: string
  enabled: number
  config_json: string
  default_model_id: string | null
}

interface DefinitionStep {
  id: string
  title: string
  owner: TargetKey
  projectId: string
  output: string
  dependsOn: string[]
  gate: boolean | string
}

interface AttemptMessage {
  role: string
  text: string
  time: string
}

interface StepDispatch {
  route: 'task' | 'reply'
  conversationId: string
  clientId: string
  turnId: string
  inputId?: string
  generationId?: string
  projectId?: string
  target: TargetKey
  submittedAt: string
}

interface RunAttempt {
  attemptId: string
  state: string
  inputs: unknown[]
  messages: AttemptMessage[]
  tools: unknown[]
  output: unknown
  error: string | null
  dispatch?: StepDispatch
  dispatchStartedAt?: string
  schedulerAttemptId?: string | null
}

interface RunStep {
  stepId: string
  title?: string
  workerId: string
  owner?: TargetKey
  projectId?: string
  dependsOn: string[]
  gate: boolean | string
  state: string
  attempts: RunAttempt[]
  output: unknown
  error?: string | null
}

interface WorkflowRow {
  id: string
  name: string
  owner_json: string
  space_id: string | null
  project_ids_json: string
  goal: string | null
  steps_json: string
  version: number
  state: string
  created_at: string
  updated_at: string
}

interface WorkflowRunRow {
  id: string
  workflow_id: string | null
  conversation_id: string
  goal: string
  space_id: string | null
  space_version: number | null
  definition_version: number | null
  scope_json: string
  workers_json: string
  approval: string
  execute: number
  preview: number
  preview_reason: string | null
  state: string
  revision: number
  steps_json: string
  summary: string | null
  error: string | null
  created_at: string
  updated_at: string
  started_at: string | null
  ended_at: string | null
}

interface RunEventRow {
  run_id: string
  seq: number
  revision: number
  kind: string
  step_id: string | null
  attempt_id: string | null
  time: string
  text: string
}

type AutomationSchedule = 'weekdays' | 'daily' | 'weekly' | 'hourly' | 'manual' | 'custom'

export type AutomationSshEngine = 'shell' | 'opencode' | 'pi' | 'dsh'

interface AutomationSshConfigInput {
  projectId: string
  engine: AutomationSshEngine
  worktreeId?: string | null
  remotePath?: string | null
  approval?: boolean
  maxConcurrent?: number
}

interface AutomationSshConfig {
  projectId: string
  engine: AutomationSshEngine
  worktreeId: string | null
  remotePath: string | null
  approval: boolean
  maxConcurrent: number
}

interface WorkflowSshTaskSnapshot {
  taskId: string
  state: string
  exitCode?: number | null
  signal?: string | null
  reason?: string | null
  timedOut?: boolean
  output?: string
  truncated?: boolean
  seq?: number
  next?: number
}

/** Minimal SSH runtime surface used by scheduled automation runs. */
export interface WorkflowSshRuntimePort {
  getRemoteProject(projectId: string): {
    projectId?: string
    id?: string
    hostId: string
    name?: string
    code?: string
    enabled: boolean
    remotePath?: string
  }
  getHost(hostId: string): {
    hostId?: string
    id?: string
    name?: string
    supported?: boolean
    authSupported?: boolean
  }
  createTask(
    projectId: string,
    input: {
      worktreeId?: string | null
      remotePath?: string | null
      engine: string
      prompt?: string | null
      args?: string[] | null
      timeoutMs?: number
      startedBy?: string
    },
  ): Promise<WorkflowSshTaskSnapshot>
  getTask(taskId: string, after?: number): WorkflowSshTaskSnapshot
  cancelTask(taskId: string): Promise<WorkflowSshTaskSnapshot>
}

interface PrecheckConfig {
  command?: string
  timeout?: number
}

interface PrecheckResult {
  exitCode: number | null
  timedOut: boolean
  durationMs: number
  command?: string
  cwd?: string | null
  stdout?: string
  stderr?: string
  outputTruncated?: boolean
  signal?: string | null
  error?: string | null
}

interface AutomationRow {
  id: string
  name: string
  owner_json: string
  space_id: string | null
  project_ids_json: string
  instruction: string
  schedule: AutomationSchedule
  at_time: string
  weekday: number | null
  rrule: string | null
  dtstart: string | null
  time_zone: string
  enabled: number
  precheck_json: string | null
  timeout_sec: number
  reuse: number
  retry_max: number
  retry_backoff_sec: number
  session_permission: string | null
  ssh_json: string | null
  version: number
  next_run_at: string | null
  last_run_at: string | null
  created_at: string
  updated_at: string
}

interface AutomationRunRow {
  id: string
  automation_id: string
  definition_version: number
  trigger: string
  scheduled_at: string
  state: string
  precheck_result_json: string | null
  conversation_id: string | null
  turn_id: string | null
  input_id: string | null
  scheduler_kind: string | null
  scheduler_generation_id: string | null
  preview: number
  reused: number
  retry_attempt: number
  retry_of_run_id: string | null
  error: string | null
  owner_json: string
  project_ids_json: string
  space_id: string | null
  started_at: string
  ended_at: string | null
  ssh_task_id: string | null
  cancel_requested_at: string | null
  approval_required: number
  approval_decided_at: string | null
  approval_reason: string | null
  created_at: string
  updated_at: string
}

interface AutomationItem {
  id: string
  name: string
  owner: TargetKey
  spaceId: string | null
  projectIds: string[]
  instruction: string
  schedule: AutomationSchedule
  at: string
  weekday: number | null
  rrule: string | null
  dtstart: string | null
  timeZone: string
  enabled: boolean
  precheck: PrecheckConfig | null
  timeout: number
  reuse: boolean
  retryMax: number
  retryBackoffSec: number
  sessionPermission: StudioSessionPermissionMode | null
  ssh: AutomationSshConfig | null
  version: number
  nextRunAt: string | null
  nextRunTimes: string[]
  lastRunAt: string | null
  createdAt: string
  updatedAt: string
}

interface AutomationRunDetail {
  runId: string
  automationId: string
  definitionVersion: number
  trigger: string
  state: string
  scheduledAt: string
  precheckResult: PrecheckResult | null
  conversationId: string | null
  turnId: string | null
  inputId: string | null
  schedulerKind: string | null
  generationId: string | null
  preview: boolean
  reused: boolean
  retryAttempt: number
  retryOfRunId: string | null
  error: string | null
  sshTaskId: string | null
  sshTask: WorkflowSshTaskSnapshot | null
  cancelRequestedAt: string | null
  approvalRequired: boolean
  approvalDecidedAt: string | null
  approvalReason: string | null
  startedAt: string
  endedAt: string | null
  steps: RunStep[]
  createdAt: string
  updatedAt: string
}

interface NormalizedAutomation {
  name: string
  owner: TargetKey
  spaceId: string | null
  projectIds: string[]
  instruction: string
  schedule: AutomationSchedule
  at: string
  weekday: number | null
  rrule: string | null
  dtstart: string | null
  timeZone: string
  enabled: boolean
  precheck: PrecheckConfig | null
  timeout: number
  reuse: boolean
  retryMax: number
  retryBackoffSec: number
  sessionPermission: StudioSessionPermissionMode | null
  ssh: AutomationSshConfig | null
}

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

function validationError(message: string, messageEn: string, details?: unknown): ApiError {
  return new ApiError(400, 'VALIDATION_ERROR', message, messageEn, details)
}

function scopeError(message: string, messageEn: string, details?: unknown): ApiError {
  return new ApiError(422, 'TARGET_SCOPE_MISMATCH', message, messageEn, details)
}

function graphError(
  reason: 'steps_empty' | 'duplicate_id' | 'missing_dependency' | 'cycle',
  message: string,
  messageEn: string,
  details?: unknown,
): ApiError {
  return new ApiError(422, WORKFLOW_GRAPH_INVALID, message, messageEn, { reason, ...(details as object | undefined) })
}

function versionConflict(
  kind: string,
  id: string,
  expectedVersion: number,
  currentVersion: number,
): ApiError {
  return new ApiError(
    409,
    'VERSION_CONFLICT',
    `${kind} ${id} 版本已变化（当前 ${currentVersion}）。`,
    `The ${kind} ${id} version is stale.`,
    { id, expectedVersion, currentVersion },
  )
}

function isValidTimeZone(timeZone: string): boolean {
  try {
    new Intl.DateTimeFormat('en-US', { timeZone }).format(new Date())
    return true
  } catch {
    return false
  }
}

interface LocalParts {
  year: number
  month: number
  day: number
  hour: number
  minute: number
  second: number
}

const formatterCache = new Map<string, Intl.DateTimeFormat>()

function localParts(date: Date, timeZone: string): LocalParts {
  let formatter = formatterCache.get(timeZone)
  if (!formatter) {
    formatter = new Intl.DateTimeFormat('en-US', {
      timeZone,
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
      hour: '2-digit',
      minute: '2-digit',
      second: '2-digit',
      hourCycle: 'h23',
    })
    formatterCache.set(timeZone, formatter)
  }
  const values: Record<string, number> = {}
  for (const part of formatter.formatToParts(date)) {
    if (part.type !== 'literal') values[part.type] = Number(part.value)
  }
  let hour = values.hour ?? 0
  if (hour === 24) hour = 0
  return {
    year: values.year ?? 1970,
    month: values.month ?? 1,
    day: values.day ?? 1,
    hour,
    minute: values.minute ?? 0,
    second: values.second ?? 0,
  }
}

function localAsUtcMs(parts: LocalParts): number {
  return Date.UTC(parts.year, parts.month - 1, parts.day, parts.hour, parts.minute, parts.second, 0)
}

function zonedTimeToUtc(
  year: number,
  month: number,
  day: number,
  hour: number,
  minute: number,
  timeZone: string,
): Date {
  const target = Date.UTC(year, month - 1, day, hour, minute, 0, 0)
  let guess = target
  for (let iteration = 0; iteration < 4; iteration += 1) {
    const parts = localParts(new Date(guess), timeZone)
    const asUtc = localAsUtcMs({ ...parts, second: 0 })
    const diff = asUtc - target
    if (diff === 0) break
    guess -= diff
  }
  return new Date(guess)
}

export interface NextRunInput {
  schedule: AutomationSchedule | string
  at: string
  weekday?: number | null
  rrule?: string | null
  dtstart?: string | null
  timeZone: string
  enabled: boolean
}

export function computeNextRunAt(input: NextRunInput, from: Date = new Date()): string | null {
  if (!input.enabled || input.schedule === 'manual') return null
  if (!isValidTimeZone(input.timeZone)) return null
  if (input.schedule === 'custom') {
    if (!input.rrule || !input.dtstart) return null
    return computeRruleNextRunAt(input.rrule, input.dtstart, input.timeZone, from)
  }
  const match = /^([01]\d|2[0-3]):([0-5]\d)$/.exec(input.at)
  if (!match) return null
  const hour = Number(match[1])
  const minute = Number(match[2])
  const nowMs = from.getTime()

  if (input.schedule === 'hourly') {
    const base = Math.floor(nowMs / 3_600_000) * 3_600_000
    for (let step = 0; step < 72; step += 1) {
      const probe = new Date(base + step * 3_600_000)
      const parts = localParts(probe, input.timeZone)
      const candidate = zonedTimeToUtc(parts.year, parts.month, parts.day, parts.hour, minute, input.timeZone)
      if (candidate.getTime() > nowMs) return candidate.toISOString()
    }
    return new Date(nowMs + 3_600_000).toISOString()
  }

  const nowLocal = localParts(from, input.timeZone)
  const startDayUtc = Date.UTC(nowLocal.year, nowLocal.month - 1, nowLocal.day)
  const weeklyTarget = input.weekday === null || input.weekday === undefined
    ? null
    : input.weekday === 7
      ? 0
      : input.weekday
  for (let offset = 0; offset <= 370; offset += 1) {
    const dayDate = new Date(startDayUtc + offset * 86_400_000)
    const dayOfWeek = dayDate.getUTCDay()
    if (input.schedule === 'weekdays' && (dayOfWeek === 0 || dayOfWeek === 6)) continue
    if (input.schedule === 'weekly') {
      if (weeklyTarget === null || dayOfWeek !== weeklyTarget) continue
    }
    const candidate = zonedTimeToUtc(
      dayDate.getUTCFullYear(),
      dayDate.getUTCMonth() + 1,
      dayDate.getUTCDate(),
      hour,
      minute,
      input.timeZone,
    )
    if (candidate.getTime() > nowMs) return candidate.toISOString()
  }
  return null
}

/**
 * Return the next few concrete runs using the same timezone-aware calculator
 * as the scheduler. Keeping this on the server avoids a second, approximate
 * RRULE implementation in the desktop UI.
 */
export function computeUpcomingRunTimes(
  input: NextRunInput,
  from: Date = new Date(),
  count = 3,
): string[] {
  const limit = Math.max(0, Math.min(12, Math.trunc(count)))
  const result: string[] = []
  let cursor = from
  for (let index = 0; index < limit; index += 1) {
    const next = computeNextRunAt(input, cursor)
    if (!next) break
    const timestamp = Date.parse(next)
    if (!Number.isFinite(timestamp)) break
    result.push(next)
    cursor = new Date(timestamp + 1)
  }
  return result
}

/** Alias kept for callers that prefer the shorter helper name. */
export const nextRunAt = computeNextRunAt

function mapWorkflowRow(row: WorkflowRow): Record<string, unknown> {
  return {
    id: row.id,
    name: row.name,
    owner: parseJson<TargetKey | null>(row.owner_json, null),
    spaceId: row.space_id,
    projectIds: parseJson<string[]>(row.project_ids_json, []),
    goal: row.goal ?? null,
    steps: parseJson<DefinitionStep[]>(row.steps_json, []),
    version: Number(row.version),
    state: row.state,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  }
}

function countAttempts(steps: RunStep[]): number {
  let count = 0
  for (const step of steps) count += step.attempts?.length ?? 0
  return count
}

function mapWorkflowRunRow(row: WorkflowRunRow): Record<string, unknown> {
  const steps = parseJson<RunStep[]>(row.steps_json, [])
  return {
    runId: row.id,
    workflowId: row.workflow_id,
    definitionVersion: row.definition_version === null ? null : Number(row.definition_version),
    conversationId: row.conversation_id || null,
    goal: row.goal,
    spaceId: row.space_id,
    spaceVersion: row.space_version === null ? null : Number(row.space_version),
    scope: parseJson<Record<string, unknown>>(row.scope_json, {}),
    workers: parseJson<Record<string, unknown>>(row.workers_json, {}),
    approval: row.approval,
    execute: Boolean(row.execute),
    preview: Boolean(row.preview),
    previewReason: row.preview_reason,
    executionMode: Boolean(row.preview) ? 'preview' : 'scheduler',
    state: row.state,
    revision: Number(row.revision),
    steps,
    dispatchCount: countAttempts(steps),
    summary: row.summary,
    error: row.error,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
    startedAt: row.started_at,
    endedAt: row.ended_at,
  }
}

function mapRunEventRow(row: RunEventRow): Record<string, unknown> {
  return {
    seq: Number(row.seq),
    runId: row.run_id,
    revision: Number(row.revision),
    kind: row.kind,
    ...(row.step_id === null ? {} : { stepId: row.step_id }),
    ...(row.attempt_id === null ? {} : { attemptId: row.attempt_id }),
    time: row.time,
    text: row.text,
  }
}

const SSH_ENGINES: readonly AutomationSshEngine[] = ['shell', 'opencode', 'pi', 'dsh']

function parseAutomationSsh(raw: string | null): AutomationSshConfig | null {
  if (!raw) return null
  const parsed = parseJson<unknown>(raw, null)
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return null
  const value = parsed as Record<string, unknown>
  const projectId = typeof value.projectId === 'string' ? value.projectId.trim() : ''
  const engine =
    typeof value.engine === 'string' && SSH_ENGINES.includes(value.engine as AutomationSshEngine)
      ? (value.engine as AutomationSshEngine)
      : null
  if (!projectId || !engine) return null
  const worktreeId =
    typeof value.worktreeId === 'string' && value.worktreeId.trim() ? value.worktreeId.trim() : null
  const remotePath =
    typeof value.remotePath === 'string' && value.remotePath.trim() ? value.remotePath.trim() : null
  const approval = value.approval !== false
  const rawMax = Number(value.maxConcurrent)
  const maxConcurrent =
    Number.isInteger(rawMax) && rawMax >= 1 && rawMax <= 10 ? rawMax : 1
  return { projectId, engine, worktreeId, remotePath, approval, maxConcurrent }
}

function sshTaskSnapshot(
  task: WorkflowSshTaskSnapshot | null | undefined,
): WorkflowSshTaskSnapshot | null {
  if (!task || typeof task.taskId !== 'string' || !task.taskId) return null
  const output = typeof task.output === 'string' ? task.output : ''
  const maxChars = 4000
  return {
    taskId: task.taskId,
    state: typeof task.state === 'string' ? task.state : 'unknown',
    exitCode: task.exitCode ?? null,
    ...(task.signal ? { signal: task.signal } : {}),
    reason: task.reason ?? null,
    timedOut: Boolean(task.timedOut),
    output: output.length > maxChars ? output.slice(output.length - maxChars) : output,
    truncated: Boolean(task.truncated) || output.length > maxChars,
    ...(typeof task.seq === 'number' ? { seq: task.seq } : {}),
    ...(typeof task.next === 'number' ? { next: task.next } : {}),
  }
}

function mapAutomationItem(row: AutomationRow): AutomationItem {
  const scheduleInput: NextRunInput = {
    schedule: row.schedule,
    at: row.at_time,
    weekday: row.weekday === null ? null : Number(row.weekday),
    rrule: row.rrule ?? null,
    dtstart: row.dtstart ?? null,
    timeZone: row.time_zone,
    enabled: Boolean(row.enabled),
  }
  return {
    id: row.id,
    name: row.name,
    owner: parseJson<TargetKey>(row.owner_json, { kind: 'bot', id: '', version: 0 }),
    spaceId: row.space_id,
    projectIds: parseJson<string[]>(row.project_ids_json, []),
    instruction: row.instruction,
    schedule: row.schedule,
    at: row.at_time,
    weekday: row.weekday === null ? null : Number(row.weekday),
    rrule: row.rrule ?? null,
    dtstart: row.dtstart ?? null,
    timeZone: row.time_zone,
    enabled: Boolean(row.enabled),
    precheck: parseJson<PrecheckConfig | null>(row.precheck_json, null),
    timeout: Number(row.timeout_sec),
    reuse: Boolean(row.reuse),
    retryMax: Number(row.retry_max ?? 0),
    retryBackoffSec: Number(row.retry_backoff_sec ?? 60),
    sessionPermission: isStudioSessionPermissionMode(row.session_permission)
      ? row.session_permission
      : null,
    ssh: parseAutomationSsh(row.ssh_json ?? null),
    version: Number(row.version),
    nextRunAt: row.next_run_at,
    nextRunTimes: computeUpcomingRunTimes(scheduleInput),
    lastRunAt: row.last_run_at,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  }
}

function mapAutomationRunRow(
  row: AutomationRunRow,
  sshTask: WorkflowSshTaskSnapshot | null = null,
): AutomationRunDetail {
  return {
    runId: row.id,
    automationId: row.automation_id,
    definitionVersion: Number(row.definition_version),
    trigger: row.trigger,
    state: row.state,
    scheduledAt: row.scheduled_at,
    precheckResult: parseJson<PrecheckResult | null>(row.precheck_result_json, null),
    conversationId: row.conversation_id,
    turnId: row.turn_id,
    inputId: row.input_id,
    schedulerKind: row.scheduler_kind,
    generationId: row.scheduler_generation_id,
    preview: Boolean(row.preview) || row.state === 'previewed',
    reused: Boolean(row.reused),
    retryAttempt: Number(row.retry_attempt ?? 0),
    retryOfRunId: row.retry_of_run_id ?? null,
    error: row.error,
    sshTaskId: row.ssh_task_id ?? null,
    sshTask: sshTaskSnapshot(sshTask),
    cancelRequestedAt: row.cancel_requested_at ?? null,
    approvalRequired: Number(row.approval_required ?? 0) === 1,
    approvalDecidedAt: row.approval_decided_at ?? null,
    approvalReason: row.approval_reason ?? null,
    startedAt: row.started_at,
    endedAt: row.ended_at,
    steps: [],
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  }
}

function appendRunEvent(
  db: RelayDatabase,
  runId: string,
  revision: number,
  kind: string,
  text: string,
  time: string,
  stepId?: string | null,
  attemptId?: string | null,
): number {
  const row = db
    .prepare('SELECT COALESCE(MAX(seq), 0) AS seq FROM studio_workflow_run_events WHERE run_id = ?')
    .get(runId) as { seq: number | bigint } | undefined
  const seq = Number(row?.seq ?? 0) + 1
  db.prepare(
    `INSERT INTO studio_workflow_run_events(run_id, seq, revision, kind, step_id, attempt_id, time, text)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
  ).run(runId, seq, revision, kind, stepId ?? null, attemptId ?? null, time, text)
  return seq
}

function makeAttempt(state: string, output: unknown = null, error: string | null = null): RunAttempt {
  return {
    attemptId: makeId('ATT'),
    state,
    inputs: [],
    messages: [],
    tools: [],
    output,
    error,
  }
}

function isGate(step: { gate?: boolean | string }): boolean {
  if (typeof step.gate === 'string') return step.gate.trim().length > 0
  return step.gate === true
}

function findTargetRow(db: RelayDatabase, key: TargetKey): TargetRow | undefined {
  return db
    .prepare(
      `SELECT id, kind, version, name, enabled, config_json, default_model_id FROM studio_targets
       WHERE kind = ? AND id = ? AND version = ? AND ${enabledStudioTargetCondition()}`,
    )
    .get(key.kind, key.id, key.version) as TargetRow | undefined
}

function requireTargetRow(db: RelayDatabase, key: TargetKey, context: string): TargetRow {
  const row = findTargetRow(db, key)
  if (!row) {
    throw scopeError(
      `${context} 指定的执行者 ${key.kind}:${key.id}@${key.version} 不可用。`,
      `The executor ${key.kind}:${key.id}@${key.version} is unavailable.`,
      { target: key },
    )
  }
  return row
}

function pickCatalogTarget(
  db: RelayDatabase,
  kind: TargetKind,
  preferredId: string,
): TargetRow | undefined {
  return db
    .prepare(
      `SELECT id, kind, version, name, enabled, config_json, default_model_id FROM studio_targets
       WHERE ${enabledStudioTargetCondition()} AND kind = ?
       ORDER BY CASE WHEN id = ? THEN 0 ELSE 1 END, id ASC, version DESC LIMIT 1`,
    )
    .get(kind, preferredId) as TargetRow | undefined
}

function targetRoutes(row: TargetRow): string[] {
  const taskTarget = productionTaskTarget(row)
  if (taskTarget) return taskTarget.routes
  const config = parseJson<{ routes?: unknown }>(row.config_json, {})
  return Array.isArray(config.routes)
    ? config.routes.filter((route): route is string => typeof route === 'string')
    : []
}

function targetReplyModelId(target: TargetRow): string | null {
  if (target.kind === 'model') return target.id
  const config = parseJson<{ models?: Array<{ id?: unknown }> }>(target.config_json, {})
  const first = Array.isArray(config.models)
    ? config.models.find((item) => item && typeof item.id === 'string' && item.id.trim())
    : undefined
  const modelId = target.default_model_id || (typeof first?.id === 'string' ? first.id.trim() : null)
  if (modelId) return modelId
  return target.kind === 'team' ? 'mdl-chat' : null
}

function replyTargetIsFixture(db: RelayDatabase, target: TargetRow): boolean {
  const modelId = targetReplyModelId(target)
  if (!modelId) return false
  const row = db
    .prepare('SELECT provider, endpoint_ref FROM studio_models WHERE id = ? ORDER BY version DESC LIMIT 1')
    .get(modelId) as { provider: string; endpoint_ref: string } | undefined
  if (!row) return modelId === 'mdl-chat' || modelId === 'mdl-vision'
  return row.provider === 'fixture' || String(row.endpoint_ref ?? '').startsWith('fixture://')
}

function generationIsFixture(db: RelayDatabase, generationId: string): boolean {
  const row = db
    .prepare(
      `SELECT turn.target_snapshot_json AS snapshot_json
       FROM studio_generations gen JOIN studio_turns turn ON turn.id = gen.turn_id
       WHERE gen.id = ?`,
    )
    .get(generationId) as { snapshot_json: string } | undefined
  if (!row) return false
  const snapshot = parseJson<{
    modelId?: unknown
    kind?: unknown
    models?: Array<{ id?: unknown }>
  }>(row.snapshot_json, {})
  let modelId =
    typeof snapshot.modelId === 'string' && snapshot.modelId.trim() ? snapshot.modelId.trim() : null
  if (!modelId) {
    const first = Array.isArray(snapshot.models)
      ? snapshot.models.find((item) => item && typeof item.id === 'string' && item.id.trim())
      : undefined
    modelId = typeof first?.id === 'string' ? first.id.trim() : null
  }
  if (!modelId && snapshot.kind === 'team') modelId = 'mdl-chat'
  if (!modelId) return true
  const model = db
    .prepare('SELECT provider, endpoint_ref FROM studio_models WHERE id = ? ORDER BY version DESC LIMIT 1')
    .get(modelId) as { provider: string; endpoint_ref: string } | undefined
  if (!model) return modelId === 'mdl-chat' || modelId === 'mdl-vision'
  return model.provider === 'fixture' || String(model.endpoint_ref ?? '').startsWith('fixture://')
}

function isUniqueConstraintError(error: unknown): boolean {
  const message = error instanceof Error ? error.message : String(error)
  return /UNIQUE constraint failed|SQLITE_CONSTRAINT_UNIQUE/i.test(message)
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

class TailByteBuffer {
  private chunks: Buffer[] = []
  private size = 0
  private truncated = false

  constructor(private readonly maxBytes: number) {}

  push(chunk: Buffer): void {
    if (chunk.length === 0) return
    if (chunk.length >= this.maxBytes) {
      this.chunks = [chunk.subarray(chunk.length - this.maxBytes)]
      this.size = this.maxBytes
      this.truncated = true
      return
    }
    this.chunks.push(chunk)
    this.size += chunk.length
    while (this.size > this.maxBytes && this.chunks.length > 0) {
      const first = this.chunks[0]!
      const excess = this.size - this.maxBytes
      if (first.length <= excess) {
        this.chunks.shift()
        this.size -= first.length
      } else {
        this.chunks[0] = first.subarray(excess)
        this.size -= excess
      }
      this.truncated = true
    }
  }

  toString(): string {
    return Buffer.concat(this.chunks).toString('utf8')
  }

  get wasTruncated(): boolean {
    return this.truncated
  }
}

interface PrecheckProcessOutcome {
  exitCode: number | null
  signal: string | null
  timedOut: boolean
  stdout: string
  stderr: string
  outputTruncated: boolean
  error: string | null
  durationMs: number
}

function runPrecheckProcess(input: {
  command: string
  cwd: string
  timeoutMs: number
}): Promise<PrecheckProcessOutcome> {
  return new Promise((resolve) => {
    const startedAt = Date.now()
    const stdout = new TailByteBuffer(PRECHECK_MAX_OUTPUT_BYTES)
    const stderr = new TailByteBuffer(PRECHECK_MAX_OUTPUT_BYTES)
    let settled = false
    let timedOut = false
    let spawnError: string | null = null
    let timer: NodeJS.Timeout | undefined
    let killFallback: NodeJS.Timeout | undefined
    let child: ChildProcess

    const finish = (code: number | null, signal: NodeJS.Signals | null): void => {
      if (settled) return
      settled = true
      if (timer) clearTimeout(timer)
      if (killFallback) clearTimeout(killFallback)
      const durationMs = Math.max(0, Date.now() - startedAt)
      resolve({
        // A timed-out shell may still report a synthetic exit code (for
        // example cmd.exe returns 1 after taskkill); timeout is authoritative.
        exitCode: timedOut ? null : code,
        signal: signal ?? null,
        timedOut,
        stdout: redactRuntimeText(stdout.toString(), '', process.env),
        stderr: redactRuntimeText(stderr.toString(), '', process.env),
        outputTruncated: stdout.wasTruncated || stderr.wasTruncated,
        error: spawnError ? redactRuntimeText(spawnError, '', process.env) : null,
        durationMs,
      })
    }

    try {
      child = crossSpawn(input.command, [], {
        cwd: input.cwd,
        env: sanitizeChildProcessEnv(process.env),
        shell: true,
        windowsHide: true,
        stdio: 'pipe',
        detached: process.platform !== 'win32',
      })
    } catch (caught) {
      spawnError = errorMessage(caught)
      finish(null, null)
      return
    }

    child.stdout?.on('data', (chunk: Buffer) => stdout.push(chunk))
    child.stderr?.on('data', (chunk: Buffer) => stderr.push(chunk))
    child.stdin?.on('error', () => {
      // The precheck command may exit without reading stdin.
    })
    child.stdin?.end()

    child.once('error', (error: NodeJS.ErrnoException) => {
      spawnError = `${error.code ? `${error.code}: ` : ''}${error.message}`
      // A spawn failure may not emit close on every platform.
      setTimeout(() => finish(null, null), 0)
    })
    child.once('close', (code, signal) => finish(code, signal as NodeJS.Signals | null))

    timer = setTimeout(() => {
      if (settled) return
      timedOut = true
      void terminateProcessTree(child.pid, {
        platform: process.platform,
        processGroup: process.platform !== 'win32',
        graceMs: 250,
      }).finally(() => {
        if (settled) return
        killFallback = setTimeout(() => {
          try {
            child.kill('SIGKILL')
          } catch {
            // Process already exited.
          }
          finish(null, null)
        }, 5000)
        killFallback.unref?.()
      })
    }, input.timeoutMs)
    timer.unref?.()
  })
}

const FIXTURE_REPLY_UNSUPPORTED =
  '该执行者没有可用于工作流的模型。请选择已配置的模型或支持工程任务的 Agent 或引擎。'

function getSpace(db: RelayDatabase, spaceId: string): { id: string; projectIds: string[] } | undefined {
  const row = db
    .prepare('SELECT id, project_ids_json FROM spaces WHERE id = ?')
    .get(spaceId) as { id: string; project_ids_json: string } | undefined
  if (!row) return undefined
  return { id: row.id, projectIds: Array.from(new Set(parseJson<string[]>(row.project_ids_json, []))) }
}

// Goal-driven runs store a space version. Reusable definitions and scheduled jobs
// have no such snapshot, so they continue to use their original project lists.
function getPlanSpace(db: RelayDatabase, id: string, expectedVersion?: number) {
  const legacy = getSpace(db, id)
  const studio = db.prepare(
    "SELECT version, archived_at, COALESCE(kind, 'space') AS kind FROM studio_spaces WHERE id = ?",
  ).get(id) as { version: number; archived_at: string | null; kind: string } | undefined
  if (legacy && studio) {
    throw scopeError('空间 ID 重复，请选择其他空间。', 'Ambiguous space identifier.', { spaceId: id })
  }
  if (legacy) return { ...legacy, version: expectedVersion ?? null, studio: false }
  if (!studio || studio.archived_at || studio.kind !== 'space') throw notFound('协作空间', id)
  if (expectedVersion !== undefined && expectedVersion !== studio.version) {
    throw versionConflict('协作空间', id, expectedVersion, studio.version)
  }
  const rows = db.prepare(
    'SELECT project_id FROM studio_space_members WHERE space_id = ? ORDER BY rowid',
  ).all(id) as Array<{ project_id: string }>
  return { id, projectIds: rows.map((row) => row.project_id), version: studio.version, studio: true }
}

function checkPlanBinding(
  db: RelayDatabase,
  space: ReturnType<typeof getPlanSpace>,
  conversationId: string,
  projectIds: string[],
): void {
  if (!space.studio) return
  const bound = db.prepare(
    `SELECT 1 FROM studio_conversation_spaces b
     JOIN work_conversations c ON c.id = b.conversation_id AND c.space_id = b.space_id
     WHERE b.conversation_id = ? AND b.space_id = ? AND b.space_version = ?`,
  ).get(conversationId, space.id, space.version)
  if (!bound) {
    throw scopeError(
      '请先将当前会话绑定到所选协作空间的最新版本，或改用预演。',
      'Bind the conversation to the selected space version before execution.',
      { spaceId: space.id, conversationId },
    )
  }
  for (const projectId of projectIds) {
    const { rootKind } = conversationProject(db, conversationId, projectId)
    if (!space.projectIds.includes(projectId) || rootKind === 'fork' || rootKind === 'linked') {
      throw scopeError(
        '会话工作树与编排空间不一致，请重新确认项目范围。',
        'The conversation checkout does not match the planning space.',
        { spaceId: space.id, conversationId, projectId },
      )
    }
  }
}

function getProjectRows(
  db: RelayDatabase,
  projectIds: string[],
): Map<string, { id: string; code: string; name: string }> {
  const result = new Map<string, { id: string; code: string; name: string }>()
  if (!projectIds.length) return result
  const placeholders = projectIds.map(() => '?').join(',')
  const rows = db
    .prepare(`SELECT id, code, name FROM projects WHERE id IN (${placeholders})`)
    .all(...projectIds) as Array<{ id: string; code: string; name: string }>
  for (const row of rows) result.set(row.id, row)
  return result
}

function normalizeDefinitionStep(input: z.infer<typeof workflowStepSchema>): DefinitionStep {
  return {
    id: input.id,
    title: input.title,
    owner: { kind: input.owner.kind, id: input.owner.id, version: Number(input.owner.version) },
    projectId: input.projectId,
    output: input.output,
    dependsOn: Array.from(new Set(input.dependsOn ?? [])),
    gate: input.gate === undefined ? false : input.gate,
  }
}

function validateWorkflowGraph(steps: DefinitionStep[]): void {
  if (steps.length === 0) {
    throw graphError('steps_empty', '编排至少需要一个步骤。', 'A workflow requires at least one step.')
  }
  const byId = new Map<string, DefinitionStep>()
  for (const step of steps) {
    if (byId.has(step.id)) {
      throw graphError('duplicate_id', `步骤 ID ${step.id} 重复。`, `Duplicate step id ${step.id}.`, {
        stepId: step.id,
      })
    }
    byId.set(step.id, step)
  }
  for (const step of steps) {
    for (const dependency of step.dependsOn) {
      if (dependency === step.id) {
        throw graphError('cycle', `步骤 ${step.id} 不能依赖自身。`, `Step ${step.id} cannot depend on itself.`, {
          stepId: step.id,
          dependency,
        })
      }
      if (!byId.has(dependency)) {
        throw graphError(
          'missing_dependency',
          `步骤 ${step.id} 依赖不存在的步骤 ${dependency}。`,
          `Step ${step.id} depends on missing step ${dependency}.`,
          { stepId: step.id, dependency },
        )
      }
    }
  }
  const colors = new Map<string, 0 | 1 | 2>()
  const visit = (stepId: string, path: string[]): void => {
    const color = colors.get(stepId) ?? 0
    if (color === 1) {
      throw graphError('cycle', `步骤依赖存在环：${[...path, stepId].join(' -> ')}。`, 'Workflow dependency cycle detected.', {
        stepId,
        path: [...path, stepId],
      })
    }
    if (color === 2) return
    colors.set(stepId, 1)
    const step = byId.get(stepId)
    if (step) {
      for (const dependency of step.dependsOn) visit(dependency, [...path, stepId])
    }
    colors.set(stepId, 2)
  }
  for (const stepId of byId.keys()) visit(stepId, [])
}

function validateWorkflowTargetsAndScope(
  db: RelayDatabase,
  input: {
    owner: TargetKey
    spaceId: string | null
    projectIds: string[]
    steps: DefinitionStep[]
  },
): void {
  requireTargetRow(db, input.owner, '编排负责人')
  for (const step of input.steps) requireTargetRow(db, step.owner, `步骤 ${step.id}`)

  let spaceProjects: string[] | null = null
  if (input.spaceId) {
    const space = getSpace(db, input.spaceId)
    if (!space) throw notFound('协作空间', input.spaceId)
    spaceProjects = space.projectIds
  }
  const declared = Array.from(new Set(input.projectIds))
  if (spaceProjects) {
    const outside = declared.filter((projectId) => !spaceProjects!.includes(projectId))
    if (outside.length) {
      throw scopeError(
        '部分项目不属于指定空间。',
        'Some projects do not belong to the specified space.',
        { spaceId: input.spaceId, projectIds: outside },
      )
    }
  }
  const checkProjectExistence = spaceProjects !== null || declared.length > 0
  const allProjectIds = new Set<string>([...declared, ...input.steps.map((step) => step.projectId)])
  const rows = getProjectRows(db, checkProjectExistence ? [...allProjectIds] : [])
  const missingDeclared = declared.filter((projectId) => !rows.has(projectId))
  if (missingDeclared.length) {
    throw scopeError(
      '指定的项目不存在。',
      'Some specified projects were not found.',
      { projectIds: missingDeclared },
    )
  }
  for (const step of input.steps) {
    if (checkProjectExistence && !rows.has(step.projectId)) {
      throw scopeError(
        `步骤 ${step.id} 指定的项目 ${step.projectId} 不存在。`,
        `Project ${step.projectId} for step ${step.id} was not found.`,
        { stepId: step.id, projectId: step.projectId },
      )
    }
    if (spaceProjects && !spaceProjects.includes(step.projectId)) {
      throw scopeError(
        `步骤 ${step.id} 的项目 ${step.projectId} 不属于指定空间。`,
        `Project ${step.projectId} for step ${step.id} does not belong to the space.`,
        { stepId: step.id, projectId: step.projectId, spaceId: input.spaceId },
      )
    }
    if (declared.length > 0 && !declared.includes(step.projectId)) {
      throw scopeError(
        `步骤 ${step.id} 的项目 ${step.projectId} 不在编排项目范围内。`,
        `Project ${step.projectId} for step ${step.id} is outside the workflow scope.`,
        { stepId: step.id, projectId: step.projectId, projectIds: declared },
      )
    }
  }
}

function stepDepsReady(step: RunStep, steps: RunStep[]): boolean {
  return (step.dependsOn ?? []).every((dependency) => {
    const upstream = steps.find((candidate) => candidate.stepId === dependency)
    return upstream?.state === 'completed'
  })
}

function propagateBlockedSteps(
  steps: RunStep[],
  events: Array<{ kind: string; stepId?: string; attemptId?: string; text: string }>,
): void {
  let changed = true
  while (changed) {
    changed = false
    for (const step of steps) {
      if (step.state !== 'pending') continue
      const blockedBy = (step.dependsOn ?? [])
        .map((depId) => steps.find((candidate) => candidate.stepId === depId))
        .find(
          (upstream) =>
            upstream &&
            ['failed', 'stopped', 'rejected', 'skipped', 'canceled'].includes(upstream.state),
        )
      if (!blockedBy) continue
      step.state = 'skipped'
      step.error = `上游步骤 ${blockedBy.stepId} 未成功，受控调度器不会派发此步骤。`
      events.push({
        kind: 'skipped',
        stepId: step.stepId,
        text: step.error,
      })
      changed = true
    }
  }
}

function deriveRunState(steps: RunStep[]): string {
  if (steps.some((step) => step.state === 'waiting_decision')) return 'waiting_decision'
  if (
    steps.some((step) =>
      ['running', 'waiting_reply', 'stopping'].includes(step.state),
    )
  ) {
    return 'running'
  }
  if (steps.some((step) => step.state === 'queued' || step.state === 'dispatching')) return 'queued'
  if (steps.length > 0 && steps.every((step) => step.state === 'completed')) return 'completed'
  if (steps.some((step) => step.state === 'failed')) return 'failed'
  if (steps.some((step) => step.state === 'stopped')) return 'stopped'
  if (steps.every((step) => step.state === 'skipped')) return 'failed'
  return 'queued'
}

function buildWorkflowStepPrompt(input: {
  goal: string
  step: RunStep
  steps: RunStep[]
  message?: string
}): string {
  const { step } = input
  const upstream = (step.dependsOn ?? [])
    .map((depId) => input.steps.find((candidate) => candidate.stepId === depId))
    .filter((candidate): candidate is RunStep => !!candidate && candidate.state === 'completed')
  const lines = [
    `编排步骤 ${step.stepId}：${step.title ?? step.stepId}`,
    `预期输出：${typeof step.output === 'string' ? step.output : step.output === null || step.output === undefined ? '' : JSON.stringify(step.output)}`,
    input.goal ? `编排目标：${input.goal}` : '',
  ]
  if (upstream.length) {
    lines.push('上游步骤已完成的公开结果：')
    for (const dep of upstream) {
      const value =
        typeof dep.output === 'string' ? dep.output : JSON.stringify(dep.output ?? null)
      lines.push(`- ${dep.stepId}：${value}`)
    }
  }
  if (input.message) lines.push(`补充指令：${input.message}`)
  lines.push('请仅基于当前允许的只读范围执行本步骤，并如实报告结论与证据。')
  return lines.filter((line) => line.length > 0).join('\n')
}

function extractGenerationError(raw: string | null): string {
  const parsed = parseJson<{ message?: unknown }>(raw ?? '', {})
  return typeof parsed.message === 'string' && parsed.message.trim()
    ? parsed.message
    : '受控生成未完成。'
}

function idleConversation(db: RelayDatabase, conversationId: string): boolean {
  const activeGeneration = db
    .prepare(
      `SELECT 1 AS found FROM studio_generations
       WHERE cid = ? AND state IN ('queued','streaming','stopping') LIMIT 1`,
    )
    .get(conversationId)
  if (activeGeneration) return false
  const activeInput = db
    .prepare(
      `SELECT 1 AS found FROM user_input_queue
       WHERE work_conversation_id = ? AND state IN ('accepted','queued','delivered') LIMIT 1`,
    )
    .get(conversationId)
  if (activeInput) return false
  const activeRun = db
    .prepare(
      `SELECT 1 AS found FROM runs
       WHERE work_conversation_id = ? AND state NOT IN ('completed','failed','canceled','stopped','succeeded','accepted')
       LIMIT 1`,
    )
    .get(conversationId)
  if (activeRun) return false
  const activeWorkflowRun = db
    .prepare(
      `SELECT 1 AS found FROM studio_workflow_runs
       WHERE conversation_id = ? AND state IN (${ACTIVE_RUN_STATES.map(() => '?').join(',')}) LIMIT 1`,
    )
    .get(conversationId, ...ACTIVE_RUN_STATES)
  if (activeWorkflowRun) return false
  return true
}

function sameStringSet(left: string[], right: string[]): boolean {
  const a = [...new Set(left)].sort()
  const b = [...new Set(right)].sort()
  if (a.length !== b.length) return false
  return a.every((value, index) => value === b[index])
}

// ---------------------------------------------------------------------------
// Zod schemas
// ---------------------------------------------------------------------------

const targetKeySchema = z
  .object({
    kind: z.enum(['model', 'engine', 'agent', 'bot', 'team']),
    id: z.string().trim().min(1).max(128),
    version: z.coerce.number().int().positive(),
  })
  .strict()

const scopeSchema = z
  .object({
    mode: z.enum(['auto', 'conversation', 'all', 'selected']),
    projectIds: z.array(z.string().trim().min(1).max(128)).max(20).optional(),
  })
  .strict()

const workersSchema = z
  .object({
    mode: z.enum(['auto', 'agent', 'bot', 'target']),
    target: targetKeySchema.optional(),
  })
  .strict()

const workflowPlanSchema = z
  .object({
    // An explicit null keeps a preview in the draft. Older callers omit the ID
    // to request an empty conversation that can be opened from the resulting run.
    conversationId: z.string().trim().min(1).max(128).nullable().optional(),
    goal: z.string().trim().min(1).max(4000),
    spaceId: z.string().trim().min(1).max(128),
    spaceVersion: z.coerce.number().int().positive().optional(),
    scope: scopeSchema,
    workers: workersSchema,
    approval: z.enum(['auto', 'before_summary', 'none']),
    execute: z.boolean(),
  })
  .strict()

type WorkflowPlanInput = z.infer<typeof workflowPlanSchema>

const workflowStepSchema = z
  .object({
    id: z.string().trim().min(1).max(64),
    title: z.string().trim().min(1).max(200),
    owner: targetKeySchema,
    projectId: z.string().trim().min(1).max(128),
    output: z.string().trim().min(1).max(4000),
    dependsOn: z.array(z.string().trim().min(1).max(64)).max(50).optional().default([]),
    gate: z.union([z.boolean(), z.string().trim().min(1).max(200)]).optional(),
  })
  .strict()

const createWorkflowSchema = z
  .object({
    name: z.string().trim().min(1).max(200),
    owner: targetKeySchema,
    spaceId: z.string().trim().min(1).max(128).nullable().optional(),
    projectIds: z.array(z.string().trim().min(1).max(128)).max(20).optional().default([]),
    goal: z.string().trim().min(1).max(4000).nullable().optional(),
    steps: z.array(workflowStepSchema).max(200),
  })
  .strict()

const updateWorkflowSchema = z
  .object({
    expectedVersion: z.coerce.number().int().positive(),
    name: z.string().trim().min(1).max(200).optional(),
    owner: targetKeySchema.optional(),
    spaceId: z.string().trim().min(1).max(128).nullable().optional(),
    projectIds: z.array(z.string().trim().min(1).max(128)).max(20).optional(),
    goal: z.string().trim().min(1).max(4000).nullable().optional(),
    steps: z.array(workflowStepSchema).max(200).optional(),
  })
  .strict()

const workflowRunSchema = z
  .object({
    expectedVersion: z.coerce.number().int().positive(),
    conversationId: z.string().trim().min(1).max(128),
  })
  .strict()

const runActionSchema = z
  .object({
    revision: z.coerce.number().int().nonnegative(),
    action: z.enum(['message', 'retry', 'pause', 'resume', 'stop', 'approve', 'reject']),
    stepId: z.string().trim().min(1).max(64).optional(),
    attemptId: z.string().trim().min(1).max(128).optional(),
    message: z.string().trim().min(1).max(4000).optional(),
    reason: z.string().trim().min(1).max(2000).optional(),
  })
  .strict()

const listQuerySchema = z
  .object({
    limit: z.coerce.number().int().min(1).max(100).optional(),
    cursor: z.string().trim().regex(/^\d+$/).optional(),
  })
  .strict()

const eventsQuerySchema = z
  .object({
    after: z.coerce.number().int().min(0).optional().default(0),
    limit: z.coerce.number().int().min(1).max(500).optional().default(100),
  })
  .strict()

const precheckSchema = z
  .object({
    command: z.string().trim().min(1).max(1000).optional(),
    timeout: z.coerce.number().int().min(1).max(3600).optional(),
  })
  .strict()

const atSchema = z.string().trim().regex(/^([01]\d|2[0-3]):[0-5]\d$/)
const timeZoneSchema = z.string().trim().min(1).max(64)
const scheduleSchema = z.enum(['weekdays', 'daily', 'weekly', 'hourly', 'manual', 'custom'])
const rruleSchema = z.string().trim().min(1).max(2048)
const dtstartSchema = z.string().trim().min(1).max(64)

const automationSessionPermissionSchema = z
  .enum(['ask', 'accept_edits', 'approve_for_me', 'full_access'])
  .nullable()

const automationSshSchema = z
  .object({
    projectId: z.string().trim().min(1).max(100),
    engine: z.enum(['shell', 'opencode', 'pi', 'dsh']),
    worktreeId: z.string().trim().max(500).nullable().optional(),
    remotePath: z.string().trim().max(500).nullable().optional(),
    approval: z.boolean().optional(),
    maxConcurrent: z.coerce.number().int().min(1).max(10).optional(),
  })
  .strict()

const createAutomationSchema = z
  .object({
    name: z.string().trim().min(1).max(120),
    owner: targetKeySchema,
    spaceId: z.string().trim().min(1).max(128).nullable().optional(),
    projectIds: z.array(z.string().trim().min(1).max(128)).max(20).optional(),
    instruction: z.string().trim().min(1).max(4000),
    schedule: scheduleSchema,
    at: atSchema.optional(),
    weekday: z.coerce.number().int().min(0).max(7).nullable().optional(),
    rrule: rruleSchema.nullable().optional(),
    dtstart: dtstartSchema.nullable().optional(),
    timeZone: timeZoneSchema,
    enabled: z.boolean().optional(),
    precheck: precheckSchema.nullable().optional(),
    timeout: z.coerce.number().int().min(1).max(3600).optional(),
    reuse: z.boolean().optional(),
    retryMax: z.coerce.number().int().min(0).max(5).optional(),
    retryBackoffSec: z.coerce.number().int().min(1).max(3600).optional(),
    sessionPermission: automationSessionPermissionSchema.optional(),
    ssh: automationSshSchema.nullable().optional(),
  })
  .strict()

const updateAutomationSchema = z
  .object({
    expectedVersion: z.coerce.number().int().positive(),
    name: z.string().trim().min(1).max(120).optional(),
    owner: targetKeySchema.optional(),
    spaceId: z.string().trim().min(1).max(128).nullable().optional(),
    projectIds: z.array(z.string().trim().min(1).max(128)).max(20).optional(),
    instruction: z.string().trim().min(1).max(4000).optional(),
    schedule: scheduleSchema.optional(),
    at: atSchema.optional(),
    weekday: z.coerce.number().int().min(0).max(7).nullable().optional(),
    rrule: rruleSchema.nullable().optional(),
    dtstart: dtstartSchema.nullable().optional(),
    timeZone: timeZoneSchema.optional(),
    enabled: z.boolean().optional(),
    precheck: precheckSchema.nullable().optional(),
    timeout: z.coerce.number().int().min(1).max(3600).optional(),
    reuse: z.boolean().optional(),
    retryMax: z.coerce.number().int().min(0).max(5).optional(),
    retryBackoffSec: z.coerce.number().int().min(1).max(3600).optional(),
    sessionPermission: automationSessionPermissionSchema.optional(),
    ssh: automationSshSchema.nullable().optional(),
  })
  .strict()

const automationRuntimeUpdateSchema = z
  .object({
    scheduleEnabled: z.boolean().optional(),
    residentDaemonEnabled: z.boolean().optional(),
  })
  .strict()
  .refine(
    (value) => value.scheduleEnabled !== undefined || value.residentDaemonEnabled !== undefined,
    { message: 'scheduleEnabled or residentDaemonEnabled is required' },
  )

const automationRunApprovalSchema = z
  .object({
    action: z.enum(['approve', 'reject']),
    reason: z.string().trim().min(1).max(500).optional(),
  })
  .strict()

const automationRunCancelSchema = z
  .object({
    reason: z.string().trim().min(1).max(500).optional(),
  })
  .strict()

const automationRunSchema = z
  .object({
    expectedVersion: z.coerce.number().int().positive(),
    dryRun: z.boolean().optional(),
    previousRunId: z.string().trim().min(1).max(128).optional(),
    now: z.string().trim().min(1).max(64).optional(),
  })
  .strict()

const deleteAutomationSchema = z
  .object({
    expectedVersion: z.coerce.number().int().positive().optional(),
  })
  .strict()

// ---------------------------------------------------------------------------
// Service
// ---------------------------------------------------------------------------

type ServiceDeps = {
  db: RelayDatabase
  events: EventBus
  studio?: StudioService
  conversations?: WorkConversationService
  sshRuntime?: WorkflowSshRuntimePort
}

export const STUDIO_RUNTIME_TICK_ENV = 'RELAY_STUDIO_RUNTIME_TICK_MS'
export const STUDIO_AUTOMATION_SCHEDULER_SETTING = 'automation_scheduler_enabled'
export const STUDIO_RESIDENT_DAEMON_SETTING = 'automation_resident_daemon_enabled'
export const STUDIO_AUTOMATION_MISSED_GRACE_MINUTES = 720
const AUTOMATION_MISSED_GRACE_EXTRA_MS = 120_000
const RUNTIME_ADVANCE_INTERVAL_MS = 500
const RUNTIME_SETTING_INTERVAL_MS = 5_000

export interface WorkflowRuntimeStatus {
  scheduleEnabled: boolean
  scheduleIntervalMs: number | null
  activation: 'env-opt-in' | 'server-option' | 'setting' | 'disabled'
  settingEnabled: boolean
  settingControllable: boolean
  envVar: typeof STUDIO_RUNTIME_TICK_ENV
  configuredValue: string | null
  invalidValue: boolean
  manualAdvanceEnabled: boolean
  advanceIntervalMs: number
  schedulerRunning: boolean
  advanceTimerRunning: boolean
  pendingRetryTasks: number
  pendingRetryRuns: number
  queuedRemoteRuns: number
  activeRemoteRuns: number
  recovery: { at: string; failedDispatches: number; synced: number } | null
  residentDaemon: ResidentDaemonStatus | null
  note: string
}

/**
 * The resident automation scheduler is enabled by default (Orca-style
 * continuous host): rules fire while the backend/daemon runs unless the
 * operator explicitly turns the setting off or pins an env interval.
 */
function readAutomationSchedulerSetting(db: RelayDatabase): boolean {
  try {
    const row = db
      .prepare('SELECT value FROM studio_settings WHERE key = ?')
      .get(STUDIO_AUTOMATION_SCHEDULER_SETTING) as { value?: unknown } | undefined
    if (!row) return true
    return row.value === '1' || row.value === 'true'
  } catch {
    return true
  }
}

function readResidentDaemonSetting(db: RelayDatabase): boolean {
  try {
    const row = db
      .prepare('SELECT value FROM studio_settings WHERE key = ?')
      .get(STUDIO_RESIDENT_DAEMON_SETTING) as { value?: unknown } | undefined
    return row?.value === '1' || row?.value === 'true'
  } catch {
    return false
  }
}

function resolveRuntimeScheduleConfig(
  options: { tickIntervalMs?: number; settingEnabled?: boolean } = {},
): Pick<
  WorkflowRuntimeStatus,
  'scheduleEnabled' | 'scheduleIntervalMs' | 'activation' | 'configuredValue' | 'invalidValue'
> {
  const envVar = STUDIO_RUNTIME_TICK_ENV
  if (options.tickIntervalMs !== undefined) {
    if (Number.isFinite(options.tickIntervalMs) && options.tickIntervalMs > 0) {
      return {
        scheduleEnabled: true,
        scheduleIntervalMs: Math.max(50, Math.floor(options.tickIntervalMs)),
        activation: 'server-option',
        configuredValue: String(options.tickIntervalMs),
        invalidValue: false,
      }
    }
  }
  const raw = process.env[envVar]
  if (raw === undefined || raw.trim() === '') {
    if (options.settingEnabled === true) {
      return {
        scheduleEnabled: true,
        scheduleIntervalMs: RUNTIME_SETTING_INTERVAL_MS,
        activation: 'setting',
        configuredValue: String(RUNTIME_SETTING_INTERVAL_MS),
        invalidValue: false,
      }
    }
    return {
      scheduleEnabled: false,
      scheduleIntervalMs: null,
      activation: 'disabled',
      configuredValue: null,
      invalidValue: false,
    }
  }
  const parsed = Number(raw.trim())
  if (!Number.isFinite(parsed) || parsed <= 0) {
    return {
      scheduleEnabled: false,
      scheduleIntervalMs: null,
      activation: 'disabled',
      configuredValue: raw,
      invalidValue: true,
    }
  }
  return {
    scheduleEnabled: true,
    scheduleIntervalMs: Math.max(50, Math.floor(parsed)),
    activation: 'env-opt-in',
    configuredValue: raw,
    invalidValue: false,
  }
}

type RunEventInput = { kind: string; stepId?: string; attemptId?: string; text: string }

export class StudioWorkflowService {
  readonly db: RelayDatabase
  readonly events: EventBus
  private readonly studio?: StudioService
  private readonly conversations?: WorkConversationService
  private readonly sshRuntime?: WorkflowSshRuntimePort
  private readonly runLocks = new Map<string, Promise<unknown>>()
  private readonly automationRunLocks = new Map<string, Promise<void>>()
  private readonly activePrechecks = new Set<string>()
  private runtimeChain: Promise<void> = Promise.resolve()
  private runtime: WorkflowRuntimeStatus = {
    scheduleEnabled: false,
    scheduleIntervalMs: null,
    activation: 'disabled',
    settingEnabled: false,
    settingControllable: true,
    envVar: STUDIO_RUNTIME_TICK_ENV,
    configuredValue: null,
    invalidValue: false,
    manualAdvanceEnabled: true,
    advanceIntervalMs: RUNTIME_ADVANCE_INTERVAL_MS,
    schedulerRunning: false,
    advanceTimerRunning: false,
    pendingRetryTasks: 0,
    pendingRetryRuns: 0,
    queuedRemoteRuns: 0,
    activeRemoteRuns: 0,
    recovery: null,
    residentDaemon: null,
    note: '定时自动调度默认常驻开启：应用运行期间按周期触发到期规则；可设置环境变量 RELAY_STUDIO_RUNTIME_TICK_MS 或页面开关覆盖。',
  }

  runtimeStatus(): WorkflowRuntimeStatus {
    let pendingRetryTasks = 0
    let pendingRetryRuns = 0
    try {
      const row = this.db
        .prepare(
          `SELECT COUNT(DISTINCT automation_id) AS tasks, COUNT(*) AS runs
           FROM studio_automation_runs
           WHERE state = 'retry_scheduled'`,
        )
        .get() as { tasks?: number | bigint; runs?: number | bigint } | undefined
      pendingRetryTasks = Number(row?.tasks ?? 0)
      pendingRetryRuns = Number(row?.runs ?? 0)
    } catch {
      // Runtime status remains readable before the automation schema exists.
    }
    let queuedRemoteRuns = 0
    let activeRemoteRuns = 0
    try {
      const queued = this.db
        .prepare(
          "SELECT COUNT(*) AS n FROM studio_automation_runs WHERE scheduler_kind = 'ssh' AND state = 'queued' AND ssh_task_id IS NULL",
        )
        .get() as { n?: number | bigint } | undefined
      const active = this.db
        .prepare(
          "SELECT COUNT(*) AS n FROM studio_automation_runs WHERE scheduler_kind = 'ssh' AND ssh_task_id IS NOT NULL AND state IN ('running','dispatching')",
        )
        .get() as { n?: number | bigint } | undefined
      queuedRemoteRuns = Number(queued?.n ?? 0)
      activeRemoteRuns = Number(active?.n ?? 0)
    } catch {
      // Counts stay zero before the schema exists.
    }
    return {
      ...this.runtime,
      pendingRetryTasks,
      pendingRetryRuns,
      queuedRemoteRuns,
      activeRemoteRuns,
    }
  }

  updateRuntimeStatus(patch: Partial<WorkflowRuntimeStatus>): void {
    this.runtime = { ...this.runtime, ...patch }
  }

  setAutomationSchedulerSetting(enabled: boolean): boolean {
    this.db.exec(`
CREATE TABLE IF NOT EXISTS studio_settings (
  key TEXT PRIMARY KEY,
  value TEXT NOT NULL,
  updated_at TEXT NOT NULL
);`)
    this.db
      .prepare(
        `INSERT INTO studio_settings(key, value, updated_at)
         VALUES (?, ?, ?)
         ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at`,
      )
      .run(STUDIO_AUTOMATION_SCHEDULER_SETTING, enabled ? '1' : '0', nowIso())
    return enabled
  }

  automationSchedulerSetting(): boolean {
    return readAutomationSchedulerSetting(this.db)
  }

  setResidentDaemonSetting(enabled: boolean): boolean {
    this.writeStudioSetting(STUDIO_RESIDENT_DAEMON_SETTING, enabled ? '1' : '0')
    return enabled
  }

  residentDaemonSetting(): boolean {
    return readResidentDaemonSetting(this.db)
  }

  private writeStudioSetting(key: string, value: string): void {
    this.db.exec(`
CREATE TABLE IF NOT EXISTS studio_settings (
  key TEXT PRIMARY KEY,
  value TEXT NOT NULL,
  updated_at TEXT NOT NULL
);`)
    this.db
      .prepare(
        `INSERT INTO studio_settings(key, value, updated_at)
         VALUES (?, ?, ?)
         ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at`,
      )
      .run(key, value, nowIso())
  }

  constructor(deps: ServiceDeps | RelayDatabase, events?: EventBus) {
    if ('prepare' in deps) {
      if (!events) throw new Error('StudioWorkflowService requires an EventBus.')
      this.db = deps
      this.events = events
    } else {
      this.db = deps.db
      this.events = deps.events
      this.studio = deps.studio
      this.conversations = deps.conversations
      this.sshRuntime = deps.sshRuntime
    }
    ensureStudioWorkflowSchema(this.db)
    seedStudioCatalog(this.db)
  }

  private async withRunLock<T>(runId: string, fn: () => Promise<T>): Promise<T> {
    const previous = this.runLocks.get(runId) ?? Promise.resolve()
    const next = previous.catch(() => undefined).then(fn)
    this.runLocks.set(runId, next)
    try {
      return await next
    } finally {
      if (this.runLocks.get(runId) === next) this.runLocks.delete(runId)
    }
  }

  private requireScheduler(): { studio: StudioService; conversations?: WorkConversationService } {
    if (!this.studio) {
      throw new ApiError(
        503,
        'CAPABILITY_UNSUPPORTED',
        '当前无法派发或执行该操作，也不会将步骤或运行标记为已完成。',
        'This action cannot be dispatched or executed, and steps and runs will not be marked as completed.',
      )
    }
    return {
      studio: this.studio,
      ...(this.conversations ? { conversations: this.conversations } : {}),
    }
  }

  private emitRunUpdated(
    runId: string,
    revision: number,
    state: string,
    conversationId?: string | null,
    extra: Record<string, unknown> = {},
  ): void {
    this.events.emit(
      'studio.run.updated',
      { runId, revision, state, ...extra },
      { runId, ...(conversationId ? { conversationId } : {}) },
    )
  }

  private createEmptyStudioConversation(title: string): string {
    const now = nowIso()
    const conversationId = makeId('CNV')
    const cleanTitle = title.trim().slice(0, 40) || '新会话'
    this.db
      .prepare(
        `INSERT INTO work_conversations(
          id, code, title, title_en, space_id, primary_project_id, kind, state, revision,
          active_mission_id, created_at, updated_at, archived_at, canceled_at
        ) VALUES (?, ?, ?, ?, NULL, NULL, 'solo', 'active', 0, NULL, ?, ?, NULL, NULL)`,
      )
      .run(conversationId, conversationId, cleanTitle, cleanTitle, now, now)
    this.db
      .prepare('INSERT INTO studio_conversations(cid, protocol, created_at, upgraded_at) VALUES (?, 1, ?, NULL)')
      .run(conversationId, now)
    return conversationId
  }

  // ---- workflow plans -----------------------------------------------------

  async createWorkflowPlan(body: WorkflowPlanInput): Promise<
    | {
        runId: string
        revision: number
        state: string
        preview: true
        previewReason: string
        executeRequested: boolean
        dispatched: false
      }
    | {
        runId: string
        revision: number
        state: string
        preview: false
        previewReason: null
        executeRequested: true
        dispatched: boolean
        executionMode: 'scheduler'
      }
  > {
    if (body.execute && !body.conversationId) {
      throw validationError(
        'execute=true 时必须提供已打开的会话 conversationId，用于受控任务调度器派发与人工审批；本次未创建运行记录或会话。',
        'execute=true requires an existing conversationId for controlled scheduler dispatch and approvals; no run or conversation was created.',
        { field: 'conversationId' },
      )
    }
    const existingConversationId = body.conversationId
    let existingConversation: { id: string; revision: number; state: string } | undefined
    if (existingConversationId) {
      existingConversation = requireStudioConversationRow(this.db, existingConversationId)
      if (
        body.execute &&
        (existingConversation.state === 'canceled' || existingConversation.state === 'archived')
      ) {
        throw new ApiError(
          409,
          'CONVERSATION_READ_ONLY',
          '会话已取消或归档，不能作为目标驱动正式运行的来源。',
          'The conversation is canceled or archived and cannot run goal-driven workflows.',
          { conversationId: existingConversationId, state: existingConversation.state },
        )
      }
    }

    const space = getPlanSpace(this.db, body.spaceId, body.spaceVersion)
    const spaceProjectIds = space.projectIds
    const requested = Array.from(new Set((body.scope.projectIds ?? []).map((id) => id.trim()).filter(Boolean)))
    if ((body.scope.mode === 'selected' || body.scope.mode === 'conversation') && requested.length === 0) {
      throw validationError(
        'scope.mode 为 selected 或 conversation 时必须提供 projectIds。',
        'scope.projectIds is required for selected or conversation scope.',
        { field: 'scope.projectIds', mode: body.scope.mode },
      )
    }
    if (requested.length) {
      const outside = requested.filter((projectId) => !spaceProjectIds.includes(projectId))
      if (outside.length) {
        throw scopeError(
          '指定项目不属于该空间。',
          'Some selected projects do not belong to the space.',
          { spaceId: body.spaceId, projectIds: outside },
        )
      }
    }
    let projectIds: string[]
    if (body.scope.mode === 'all') projectIds = [...spaceProjectIds]
    else if (body.scope.mode === 'auto') projectIds = requested.length ? requested : [...spaceProjectIds]
    else projectIds = requested
    if (!projectIds.length) {
      throw scopeError(
        '空间内没有可用于编排的项目。',
        'The space has no projects available for orchestration.',
        { spaceId: body.spaceId },
      )
    }
    const projectRows = getProjectRows(this.db, projectIds)
    const missingProjects = projectIds.filter((projectId) => !projectRows.has(projectId))
    if (missingProjects.length) {
      throw scopeError(
        '编排项目不存在。',
        'Some orchestration projects were not found.',
        { projectIds: missingProjects },
      )
    }

    // Resolve worker target.
    let workerRow: TargetRow | undefined
    if (body.workers.mode === 'target') {
      if (!body.workers.target) {
        throw validationError(
          'workers.mode=target 时必须提供 target。',
          'workers.target is required when workers.mode is target.',
          { field: 'workers.target' },
        )
      }
      workerRow = requireTargetRow(this.db, body.workers.target, '编排执行者')
    } else if (body.workers.mode === 'agent') {
      workerRow = pickCatalogTarget(this.db, 'agent', 'ag-qh')
      if (!workerRow) {
        throw scopeError('没有可用的 Agent 执行者。', 'No agent executor is available.')
      }
    } else if (body.workers.mode === 'bot') {
      workerRow = pickCatalogTarget(this.db, 'bot', 'bot-release')
      if (!workerRow) {
        throw scopeError('没有可用的 Bot 执行者。', 'No bot executor is available.')
      }
    } else {
      workerRow =
        pickCatalogTarget(this.db, 'agent', 'ag-qh') ??
        pickCatalogTarget(this.db, 'bot', 'bot-release') ??
        pickCatalogTarget(this.db, 'engine', 'eng-pi') ??
        pickCatalogTarget(this.db, 'model', 'mdl-chat')
      if (!workerRow) {
        throw scopeError('没有可用的执行者。', 'No executor is available.')
      }
    }
    const workerId = workerRow.id
    const workerOwner: TargetKey = {
      kind: workerRow.kind,
      id: workerRow.id,
      version: workerRow.version,
    }
    if (body.execute) {
      checkPlanBinding(this.db, space, existingConversation!.id, projectIds)
      // Fail clearly before creating a run when real execution prerequisites
      // are missing or the target cannot be dispatched through the scheduler.
      const routes = targetRoutes(workerRow)
      const preferTask =
        (workerRow.kind === 'agent' || workerRow.kind === 'engine') && routes.includes('task')
      const executeRoute: 'task' | 'reply' | null = preferTask
        ? 'task'
        : routes.includes('reply')
          ? 'reply'
          : null
      if (!executeRoute) {
        throw new ApiError(
          422,
          'ROUTE_UNSUPPORTED' as ErrorCode,
          `编排执行者 ${workerRow.name}（${workerRow.kind}:${workerRow.id}）不支持受控调度器可执行的 reply/task 路线，未创建运行记录。`,
          `Executor ${workerRow.name} supports neither reply nor task routes for the controlled scheduler; no run was created.`,
          { target: workerOwner },
        )
      }
      if (executeRoute === 'reply' && replyTargetIsFixture(this.db, workerRow)) {
        throw new ApiError(
          422,
          'CAPABILITY_UNSUPPORTED',
          `${FIXTURE_REPLY_UNSUPPORTED} 未创建运行记录。`,
          'Select a configured model or a task-capable agent or engine before running this workflow.',
          { target: workerOwner },
        )
      }
      const conversationId = existingConversation!.id
      const members = this.db
        .prepare('SELECT project_id FROM work_conversation_members WHERE work_conversation_id = ?')
        .all(conversationId) as Array<{ project_id: string }>
      const memberProjects = new Set(members.map((member) => member.project_id))
      const missingMemberProjects = projectIds.filter((projectId) => !memberProjects.has(projectId))
      if (missingMemberProjects.length) {
        throw scopeError(
          `会话 ${conversationId} 未关联所选项目（${missingMemberProjects.join('、')}）。受控调度器不会自动扩展会话项目范围，请先在会话中加入项目后再正式执行。`,
          'The conversation does not include all selected projects; add them before running.',
          { conversationId, missingProjects: missingMemberProjects },
        )
      }
      this.requireScheduler()
    }
    const now = nowIso()

    // Build deterministic plan graph.
    const steps: RunStep[] = []
    const firstProject = projectIds[0]!
    steps.push({
      stepId: 'S1',
      title: '定位目标与范围',
      workerId,
      owner: workerOwner,
      projectId: firstProject,
      dependsOn: [],
      gate: false,
      state: 'pending',
      attempts: [],
      output: null,
      error: null,
    })
    const branchIds: string[] = []
    projectIds.forEach((projectId, index) => {
      const project = projectRows.get(projectId)!
      const stepId = `S${index + 2}`
      branchIds.push(stepId)
      steps.push({
        stepId,
        title: `调查 ${project.code} 相关路径`,
        workerId,
        owner: workerOwner,
        projectId,
        dependsOn: ['S1'],
        gate: false,
        state: 'pending',
        attempts: [],
        output: null,
        error: null,
      })
    })
    const needsGate = body.approval === 'before_summary'
    if (needsGate) {
      steps.push({
        stepId: 'GATE',
        title: '汇总前审批',
        workerId,
        owner: workerOwner,
        projectId: firstProject,
        dependsOn: [...branchIds],
        gate: true,
        state: 'pending',
        attempts: [],
        output: null,
        error: null,
      })
    }
    steps.push({
      stepId: 'SUM',
      title: '汇总结果与建议',
      workerId,
      owner: workerOwner,
      projectId: firstProject,
      dependsOn: needsGate ? ['GATE'] : [...branchIds],
      gate: false,
      state: 'pending',
      attempts: [],
      output: null,
      error: null,
    })

    const scopeStored = {
      mode: body.scope.mode,
      projectIds,
    }
    const workersStored = {
      mode: body.workers.mode,
      ...(body.workers.target ? { target: body.workers.target } : {}),
      workerId,
    }

    if (body.execute) {
      const conversationId = existingConversation!.id
      const runId = makeId('WF-R')
      // Hold the per-run lock from insertion through initial dispatch so the
      // background runtime loop cannot dispatch the same pending steps twice.
      return this.withRunLock(runId, async () => {
        this.db.transaction(() => {
          this.db
            .prepare(
              `INSERT INTO studio_workflow_runs(
                id, workflow_id, conversation_id, goal, space_id, space_version, definition_version,
                scope_json, workers_json, approval, execute, preview, preview_reason, state, revision,
                steps_json, summary, error, created_at, updated_at, started_at, ended_at
              ) VALUES (?, NULL, ?, ?, ?, ?, NULL, ?, ?, ?, 1, 0, NULL, 'queued', 1, ?, NULL, NULL, ?, ?, ?, NULL)`,
            )
            .run(
              runId,
              conversationId,
              body.goal,
              body.spaceId,
              space.version,
              JSON.stringify(scopeStored),
              JSON.stringify(workersStored),
              body.approval,
              JSON.stringify(steps),
              now,
              now,
              now,
            )
        })
        const row = this.requireRunRow(runId)
        const events: RunEventInput[] = [
          { kind: 'planning', text: `已创建目标驱动正式运行：${body.goal}` },
        ]
        await this.dispatchReadySteps(row, steps, events)
        propagateBlockedSteps(steps, events)
        const state = deriveRunState(steps)
        const endedAt = TERMINAL_RUN_STATES.has(state) ? nowIso() : null
        const firstFailed = steps.find((step) => step.state === 'failed')
        const error =
          state === 'failed'
            ? firstFailed?.error ?? '受控调度器未能派发任何步骤。'
            : null
        const summary = state === 'completed' ? this.summaryFromSteps(steps) : null
        this.db.transaction(() => {
          this.writeRunSnapshotRaw(runId, steps, state, error, endedAt, 1, summary)
          for (const event of events) {
            appendRunEvent(
              this.db,
              runId,
              1,
              event.kind,
              event.text,
              now,
              event.stepId ?? null,
              event.attemptId ?? null,
            )
          }
        })
        this.emitRunUpdated(runId, 1, state, conversationId, { conversationId })
        const dispatched = steps.some((step) =>
          (step.attempts ?? []).some((attempt) => Boolean(attempt.dispatch)),
        )
        return {
          runId,
          revision: 1,
          state,
          preview: false as const,
          previewReason: null,
          executeRequested: true as const,
          dispatched,
          executionMode: 'scheduler' as const,
        }
      })
    }

    const events: Array<{ kind: string; stepId?: string; attemptId?: string; text: string }> = [
      { kind: 'planning', text: `已生成规则预演计划：${body.goal}` },
      {
        kind: 'preview',
        text: `预演模式：未派发任何步骤。${WORKFLOW_PREVIEW_REASON}`,
      },
    ]
    const state = 'previewed'
    const startedAt: string | null = null
    const execute = 0

    const runId = makeId('WF')
    const finalConversationId = this.db.transaction(() => {
      const sourceId = existingConversationId === undefined
        ? this.createEmptyStudioConversation(body.goal)
        : existingConversationId
      this.db
        .prepare(
          `INSERT INTO studio_workflow_runs(
            id, workflow_id, conversation_id, goal, space_id, space_version, definition_version,
            scope_json, workers_json, approval, execute, preview, preview_reason, state, revision,
            steps_json, summary, error, created_at, updated_at, started_at, ended_at
          ) VALUES (?, NULL, ?, ?, ?, ?, NULL, ?, ?, ?, ?, 1, ?, ?, 1, ?, NULL, NULL, ?, ?, ?, NULL)`,
        )
        .run(
          runId,
          // Existing installations have a NOT NULL column without a foreign key.
          sourceId ?? '',
          body.goal,
          body.spaceId,
          space.version,
          JSON.stringify(scopeStored),
          JSON.stringify(workersStored),
          body.approval,
          execute,
          WORKFLOW_PREVIEW_REASON,
          state,
          JSON.stringify(steps),
          now,
          now,
          startedAt,
        )
      for (const event of events) {
        appendRunEvent(this.db, runId, 1, event.kind, event.text, now, event.stepId ?? null, event.attemptId ?? null)
      }
      return sourceId
    })
    this.emitRunUpdated(runId, 1, state, finalConversationId, { conversationId: finalConversationId })
    return {
      runId,
      revision: 1,
      state,
      preview: true,
      previewReason: WORKFLOW_PREVIEW_REASON,
      executeRequested: body.execute,
      dispatched: false,
    }
  }

  // ---- workflow definitions ----------------------------------------------

  private requireWorkflowRow(workflowId: string): WorkflowRow {
    const row = this.db.prepare('SELECT * FROM studio_workflows WHERE id = ?').get(workflowId) as
      | WorkflowRow
      | undefined
    if (!row) throw notFound('工作流', workflowId)
    return row
  }

  createWorkflow(body: z.infer<typeof createWorkflowSchema>): { item: Record<string, unknown> } {
    const steps = body.steps.map(normalizeDefinitionStep)
    validateWorkflowGraph(steps)
    const spaceId = body.spaceId ?? null
    const projectIds = Array.from(new Set(body.projectIds ?? []))
    validateWorkflowTargetsAndScope(this.db, {
      owner: { kind: body.owner.kind, id: body.owner.id, version: Number(body.owner.version) },
      spaceId,
      projectIds,
      steps,
    })
    const now = nowIso()
    const id = makeId('WF')
    this.db
      .prepare(
        `INSERT INTO studio_workflows(
          id, name, owner_json, space_id, project_ids_json, goal, steps_json, version, state, created_at, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, 1, 'ready', ?, ?)`,
      )
      .run(
        id,
        body.name,
        JSON.stringify(body.owner),
        spaceId,
        JSON.stringify(projectIds),
        body.goal ?? null,
        JSON.stringify(steps),
        now,
        now,
      )
    return { item: mapWorkflowRow(this.requireWorkflowRow(id)) }
  }

  listWorkflows(query: z.infer<typeof listQuerySchema>): { items: Array<Record<string, unknown>>; nextCursor: string | null } {
    const limit = query.limit
    const offset = query.cursor ? Number(query.cursor) : 0
    const rows = (
      limit === undefined
        ? (this.db
            .prepare('SELECT * FROM studio_workflows ORDER BY created_at DESC, rowid DESC')
            .all() as unknown as WorkflowRow[])
        : (this.db
            .prepare('SELECT * FROM studio_workflows ORDER BY created_at DESC, rowid DESC LIMIT ? OFFSET ?')
            .all(limit + 1, offset) as unknown as WorkflowRow[])
    )
    let nextCursor: string | null = null
    const items = [...rows]
    if (limit !== undefined && items.length > limit) {
      items.pop()
      nextCursor = String(offset + limit)
    }
    return { items: items.map(mapWorkflowRow), nextCursor }
  }

  getWorkflow(workflowId: string): { item: Record<string, unknown> } {
    return { item: mapWorkflowRow(this.requireWorkflowRow(workflowId)) }
  }

  updateWorkflow(
    workflowId: string,
    body: z.infer<typeof updateWorkflowSchema>,
  ): { item: Record<string, unknown> } {
    const row = this.requireWorkflowRow(workflowId)
    if (Number(body.expectedVersion) !== Number(row.version)) {
      throw versionConflict('工作流', workflowId, Number(body.expectedVersion), Number(row.version))
    }
    const activeRun = this.db
      .prepare(
        `SELECT id, state FROM studio_workflow_runs
         WHERE workflow_id = ? AND state IN (${ACTIVE_RUN_STATES.map(() => '?').join(',')})
         ORDER BY created_at DESC, rowid DESC LIMIT 1`,
      )
      .get(workflowId, ...ACTIVE_RUN_STATES) as { id: string; state: string } | undefined
    if (activeRun) {
      throw new ApiError(
        409,
        'RESOURCE_IN_USE',
        '编排定义存在在途运行，暂时锁定编辑。',
        'The workflow definition is locked while a run is in flight.',
        { workflowId, runId: activeRun.id, state: activeRun.state },
      )
    }
    const existingOwner = parseJson<TargetKey>(row.owner_json, { kind: 'agent', id: '', version: 0 })
    const existingSteps = parseJson<DefinitionStep[]>(row.steps_json, [])
    const steps = body.steps ? body.steps.map(normalizeDefinitionStep) : existingSteps
    validateWorkflowGraph(steps)
    const owner: TargetKey = body.owner
      ? { kind: body.owner.kind, id: body.owner.id, version: Number(body.owner.version) }
      : existingOwner
    const spaceId = body.spaceId !== undefined ? body.spaceId : row.space_id
    const projectIds = body.projectIds !== undefined
      ? Array.from(new Set(body.projectIds))
      : parseJson<string[]>(row.project_ids_json, [])
    const goal = body.goal !== undefined ? body.goal : row.goal
    validateWorkflowTargetsAndScope(this.db, { owner, spaceId, projectIds, steps })
    const name = body.name ?? row.name
    const now = nowIso()
    const nextVersion = Number(row.version) + 1
    this.db.transaction(() => {
      const result = this.db
        .prepare(
          `UPDATE studio_workflows
           SET name = ?, owner_json = ?, space_id = ?, project_ids_json = ?, goal = ?, steps_json = ?,
               version = ?, state = 'ready', updated_at = ?
           WHERE id = ? AND version = ?`,
        )
        .run(
          name,
          JSON.stringify(owner),
          spaceId,
          JSON.stringify(projectIds),
          goal ?? null,
          JSON.stringify(steps),
          nextVersion,
          now,
          workflowId,
          body.expectedVersion,
        )
      if (Number(result.changes) === 0) {
        const current = this.requireWorkflowRow(workflowId)
        throw versionConflict('工作流', workflowId, Number(body.expectedVersion), Number(current.version))
      }
    })
    return { item: mapWorkflowRow(this.requireWorkflowRow(workflowId)) }
  }

  // ---- workflow runs ------------------------------------------------------

  private requireRunRow(runId: string): WorkflowRunRow {
    const row = this.db.prepare('SELECT * FROM studio_workflow_runs WHERE id = ?').get(runId) as
      | WorkflowRunRow
      | undefined
    if (!row) throw notFound('工作流运行', runId)
    return row
  }

  private writeRunSnapshotRaw(
    runId: string,
    steps: RunStep[],
    state: string,
    error: string | null,
    endedAt: string | null,
    revision: number,
    summary: string | null,
  ): void {
    const now = nowIso()
    this.db
      .prepare(
        `UPDATE studio_workflow_runs
         SET steps_json = ?, state = ?, summary = ?, error = ?, ended_at = ?, updated_at = ?,
             revision = ?
         WHERE id = ?`,
      )
      .run(JSON.stringify(steps), state, summary, error, endedAt, now, revision, runId)
  }

  private persistRun(
    runId: string,
    row: WorkflowRunRow,
    steps: RunStep[],
    state: string,
    events: RunEventInput[],
    opts: { endedAt?: string | null; error?: string | null; summary?: string | null } = {},
  ): number {
    const now = nowIso()
    const nextRevision = Number(row.revision) + 1
    const endedAt = TERMINAL_RUN_STATES.has(state)
      ? (opts.endedAt !== undefined ? opts.endedAt : row.ended_at ?? now)
      : null
    const error = opts.error !== undefined ? opts.error : row.error
    const summary =
      opts.summary !== undefined
        ? opts.summary
        : state === 'completed'
          ? this.summaryFromSteps(steps)
          : row.summary
    this.db
      .prepare(
        `UPDATE studio_workflow_runs
         SET steps_json = ?, state = ?, summary = ?, error = ?, revision = ?,
             updated_at = ?, ended_at = ?
         WHERE id = ? AND revision = ?`,
      )
      .run(
        JSON.stringify(steps),
        state,
        summary,
        error,
        nextRevision,
        now,
        endedAt,
        runId,
        Number(row.revision),
      )
    for (const event of events) {
      appendRunEvent(
        this.db,
        runId,
        nextRevision,
        event.kind,
        event.text,
        now,
        event.stepId ?? null,
        event.attemptId ?? null,
      )
    }
    return nextRevision
  }

  private summaryFromSteps(steps: RunStep[]): string | null {
    const outputs = steps
      .filter((step) => step.state === 'completed' && step.output !== null && step.output !== undefined)
      .map((step) => {
        const value =
          typeof step.output === 'string' ? step.output : JSON.stringify(step.output)
        return `${step.title ?? step.stepId}：${value}`
      })
      .filter((entry) => entry.trim().length > 0)
    if (!outputs.length) return null
    return outputs.join('\n').slice(0, 4000)
  }

  private markAttemptFailed(
    step: RunStep,
    attempt: RunAttempt,
    message: string,
    events: RunEventInput[],
    state: 'failed' | 'stopped' = 'failed',
  ): void {
    attempt.state = state === 'stopped' ? 'stopped' : 'failed'
    attempt.error = message
    step.state = state
    step.error = message
    events.push({
      kind: state === 'stopped' ? 'stop' : 'failed',
      stepId: step.stepId,
      attemptId: attempt.attemptId,
      text:
        state === 'stopped'
          ? `步骤 ${step.stepId} 已停止：${message}`
          : `步骤 ${step.stepId} 未能执行：${message}`,
    })
  }

  private async submitStepAttempt(
    row: WorkflowRunRow,
    step: RunStep,
    attempt: RunAttempt,
    steps: RunStep[],
    events: RunEventInput[],
    message?: string,
  ): Promise<void> {
    const { studio } = this.requireScheduler()
    const owner = step.owner
    if (!owner) {
      this.markAttemptFailed(step, attempt, '步骤缺少执行者定义，未提交受控调度器。', events)
      return
    }
    let target: TargetRow
    try {
      target = requireTargetRow(this.db, owner, `步骤 ${step.stepId}`)
    } catch (error) {
      this.markAttemptFailed(
        step,
        attempt,
        error instanceof Error ? error.message : String(error),
        events,
      )
      return
    }
    const routes = targetRoutes(target)
    const preferTask =
      (owner.kind === 'agent' || owner.kind === 'engine') && routes.includes('task')
    const route: 'task' | 'reply' | null =
      preferTask ? 'task' : routes.includes('reply') ? 'reply' : null
    if (!route) {
      this.markAttemptFailed(
        step,
        attempt,
        `执行者 ${target.name}（${owner.kind}:${owner.id}）不支持受控调度器可执行的 reply/task 路线，未执行。`,
        events,
      )
      return
    }
    if (route === 'reply' && replyTargetIsFixture(this.db, target)) {
      this.markAttemptFailed(step, attempt, FIXTURE_REPLY_UNSUPPORTED, events)
      return
    }
    const conversation = this.db
      .prepare('SELECT id, revision, state FROM work_conversations WHERE id = ?')
      .get(row.conversation_id) as
      | { id: string; revision: number; state: string }
      | undefined
    if (!conversation) {
      this.markAttemptFailed(step, attempt, `会话 ${row.conversation_id} 不存在，未提交受控调度器。`, events)
      return
    }
    const clientId = makeId('WFC')
    const body = buildWorkflowStepPrompt({
      goal: row.goal,
      step,
      steps,
      ...(message ? { message } : {}),
    })
    const selectedTarget: StudioSelectedTarget = {
      kind: owner.kind,
      id: owner.id,
      version: owner.version,
    }
    const input: StudioInput =
      route === 'task'
        ? {
            clientId,
            body,
            target: selectedTarget,
            route: 'task',
            intent: 'inspect',
            projectIds: [step.projectId ?? ''],
          }
        : {
            clientId,
            body,
            target: selectedTarget,
            route: 'reply',
            intent: 'ask',
            projectIds: [],
          }
    let receipt: StudioReceipt
    try {
      // Steps can resume hours after preflight, after a rebind or a membership edit.
      if (!row.workflow_id && row.space_id && step.projectId) {
        const space = getPlanSpace(this.db, row.space_id, row.space_version ?? undefined)
        checkPlanBinding(this.db, space, row.conversation_id, [step.projectId])
      }
      const result = await studio.submitInput(row.conversation_id, {
        expectedConversationRevision: Number(conversation.revision),
        input,
      })
      receipt = result.receipt
    } catch (error) {
      this.markAttemptFailed(
        step,
        attempt,
        error instanceof Error ? error.message : String(error),
        events,
      )
      return
    }
    const submittedAt = nowIso()
    attempt.state = 'queued'
    attempt.error = null
    if (receipt.route === 'task') {
      attempt.dispatch = {
        route: 'task',
        conversationId: row.conversation_id,
        clientId,
        turnId: receipt.turnId,
        inputId: receipt.inputId,
        ...(step.projectId ? { projectId: step.projectId } : {}),
        target: owner,
        submittedAt,
      }
    } else {
      attempt.dispatch = {
        route: 'reply',
        conversationId: row.conversation_id,
        clientId,
        turnId: receipt.turnId,
        generationId: receipt.generationId,
        target: owner,
        submittedAt,
      }
    }
    step.state = 'queued'
    step.error = null
    events.push({
      kind: 'dispatch',
      stepId: step.stepId,
      attemptId: attempt.attemptId,
      text: `已提交受控任务调度器（${receipt.route}）：步骤 ${step.stepId} · ${
        receipt.route === 'task' ? `输入 ${receipt.inputId}` : `生成 ${receipt.generationId}`
      }`,
    })
  }

  private async dispatchReadySteps(
    row: WorkflowRunRow,
    steps: RunStep[],
    events: RunEventInput[],
  ): Promise<boolean> {
    if (['paused', 'stopped', 'rejected', 'canceled'].includes(row.state)) return false
    let changed = false
    for (const step of steps) {
      if (step.state !== 'pending') continue
      if (!stepDepsReady(step, steps)) continue
      if (isGate(step)) {
        const attempt = makeAttempt('waiting_decision')
        if (!Array.isArray(step.attempts)) step.attempts = []
        step.attempts.push(attempt)
        step.state = 'waiting_decision'
        step.error = null
        changed = true
        events.push({
          kind: 'gate',
          stepId: step.stepId,
          attemptId: attempt.attemptId,
          text: `等待人工审批：${step.title ?? step.stepId}`,
        })
        continue
      }
      const attempt = makeAttempt('dispatching')
      attempt.dispatchStartedAt = nowIso()
      if (!Array.isArray(step.attempts)) step.attempts = []
      step.attempts.push(attempt)
      step.state = 'queued'
      step.error = null
      changed = true
      await this.submitStepAttempt(row, step, attempt, steps, events)
    }
    propagateBlockedSteps(steps, events)
    return changed
  }

  private syncAttemptFromScheduler(
    runState: string,
    step: RunStep,
    attempt: RunAttempt,
  ): { changed: boolean; event?: RunEventInput } {
    if (!['dispatching', 'queued', 'running', 'stopping'].includes(attempt.state)) {
      return { changed: false }
    }
    const oldStepState = step.state
    const oldAttemptState = attempt.state
    const oldOutput = JSON.stringify(attempt.output ?? null)
    const oldError = attempt.error ?? null
    const oldSchedulerAttemptId = attempt.schedulerAttemptId ?? null
    const dispatch = attempt.dispatch
    if (!dispatch) {
      if (attempt.state === 'dispatching' && attempt.dispatchStartedAt) {
        const started = Date.parse(attempt.dispatchStartedAt)
        if (Number.isFinite(started) && Date.now() - started > 60_000) {
          step.state = 'failed'
          attempt.state = 'failed'
          const message =
            '调度提交超过 60 秒未收到回执，可能因服务中断未完成；不会假定成功，请人工重试。'
          step.error = message
          attempt.error = message
          return {
            changed: true,
            event: {
              kind: 'failed',
              stepId: step.stepId,
              attemptId: attempt.attemptId,
              text: `步骤 ${step.stepId} 未能执行：${message}`,
            },
          }
        }
      }
      return { changed: false }
    }

    let nextStepState: string = oldStepState
    let nextAttemptState: string = oldAttemptState
    let nextOutput: unknown = attempt.output ?? null
    let nextError: string | null = oldError

    if (dispatch.route === 'task' && dispatch.inputId) {
      const input = this.db
        .prepare('SELECT * FROM user_input_queue WHERE id = ?')
        .get(dispatch.inputId) as
        | {
            state: string
            reason: string
            delivery_stage: string
            delivered_attempt_id: string | null
          }
        | undefined
      if (!input) {
        nextStepState = 'failed'
        nextAttemptState = 'failed'
        nextError = `受控调度器未找到输入记录 ${dispatch.inputId}。`
      } else if (input.state === 'accepted' || input.state === 'queued') {
        nextStepState = attempt.state === 'running' ? 'running' : 'queued'
        nextAttemptState = attempt.state === 'running' ? 'running' : 'queued'
      } else if (input.state === 'delivered' || input.state === 'applied') {
        if (!input.delivered_attempt_id) {
          if (input.state === 'delivered') {
            nextStepState = 'queued'
            nextAttemptState = 'queued'
          } else {
            nextStepState = 'failed'
            nextAttemptState = 'failed'
            nextError = '受控调度器已受理输入，但没有记录执行尝试，无法确认结果。'
          }
        } else {
          const attemptRow = this.db
            .prepare('SELECT * FROM run_attempts WHERE id = ?')
            .get(input.delivered_attempt_id) as
            | {
                outcome: string
                recovery_state: string
                run_id: string
              }
            | undefined
          if (!attemptRow) {
            nextStepState = 'failed'
            nextAttemptState = 'failed'
            nextError = `受控调度器缺少执行尝试 ${input.delivered_attempt_id}。`
          } else if (attemptRow.outcome === 'pending') {
            nextStepState = 'running'
            nextAttemptState = 'running'
          } else if (attemptRow.outcome === 'completed' || attemptRow.outcome === 'passed') {
            const reply = this.db
              .prepare(
                `SELECT body FROM work_conversation_items
                 WHERE work_conversation_id = ? AND source_type = 'attempt_reply' AND source_id = ?
                 ORDER BY seq DESC, rowid DESC LIMIT 1`,
              )
              .get(dispatch.conversationId, input.delivered_attempt_id) as
              | { body: string | null }
              | undefined
            nextStepState = 'completed'
            nextAttemptState = 'completed'
            nextOutput = reply?.body ?? null
            nextError = null
          } else if (attemptRow.outcome === 'canceled') {
            const stopped = runState === 'stopped'
            nextStepState = stopped ? 'stopped' : 'failed'
            nextAttemptState = stopped ? 'stopped' : 'failed'
            nextError = input.reason || '受控调度器尝试已停止或取消。'
          } else {
            const runRow = this.db
              .prepare('SELECT blocked_reason, last_event FROM runs WHERE id = ?')
              .get(attemptRow.run_id) as
              | { blocked_reason: string | null; last_event: string | null }
              | undefined
            nextStepState = 'failed'
            nextAttemptState = 'failed'
            const recoveryNote =
              attemptRow.recovery_state === 'interrupted' || attemptRow.recovery_state === 'unknown'
                ? `（恢复状态：${attemptRow.recovery_state}，结果需人工核对）`
                : ''
            nextError =
              (runRow?.blocked_reason || runRow?.last_event || '受控调度器执行尝试失败。') +
              recoveryNote
          }
        }
      } else if (input.state === 'rejected') {
        nextStepState = 'failed'
        nextAttemptState = 'failed'
        nextError = input.reason || '受控调度器拒绝了该任务输入。'
      } else if (input.state === 'canceled') {
        nextStepState = runState === 'stopped' ? 'stopped' : 'failed'
        nextAttemptState = nextStepState
        nextError = input.reason || '任务输入已被撤回或取消。'
      } else if (input.state === 'unknown') {
        nextStepState = 'failed'
        nextAttemptState = 'unknown'
        nextError = `输入结果未知：${input.reason || '需要人工核对，不会自动重发'}。`
      }
    } else if (dispatch.route === 'reply' && dispatch.generationId) {
      const generation = this.db
        .prepare('SELECT state, error_json FROM studio_generations WHERE id = ?')
        .get(dispatch.generationId) as
        | { state: string; error_json: string | null }
        | undefined
      if (!generation) {
        nextStepState = 'failed'
        nextAttemptState = 'failed'
        nextError = `受控生成记录 ${dispatch.generationId} 不存在。`
      } else if (generation.state === 'queued') {
        nextStepState = 'queued'
        nextAttemptState = 'queued'
      } else if (generation.state === 'streaming' || generation.state === 'stopping') {
        nextStepState = 'running'
        nextAttemptState = 'running'
      } else if (generation.state === 'completed') {
        if (generationIsFixture(this.db, dispatch.generationId)) {
          nextStepState = 'failed'
          nextAttemptState = 'failed'
          nextError = FIXTURE_REPLY_UNSUPPORTED
        } else {
          const reply = this.db
            .prepare(
              `SELECT body FROM work_conversation_items
               WHERE work_conversation_id = ? AND source_type = 'studio_reply' AND source_id = ?
               ORDER BY seq DESC, rowid DESC LIMIT 1`,
            )
            .get(dispatch.conversationId, dispatch.generationId) as
            | { body: string | null }
            | undefined
          nextStepState = 'completed'
          nextAttemptState = 'completed'
          nextOutput = reply?.body ?? null
          nextError = null
        }
      } else if (generation.state === 'stopped') {
        nextStepState = runState === 'stopped' ? 'stopped' : 'failed'
        nextAttemptState = nextStepState
        nextError = '受控回复生成已停止。'
      } else if (generation.state === 'unknown') {
        nextStepState = 'failed'
        nextAttemptState = 'unknown'
        nextError = '生成结果未知，需要人工核对；不会自动重发。'
      } else {
        nextStepState = 'failed'
        nextAttemptState = 'failed'
        nextError =
          generation.state === 'interrupted'
            ? '生成在服务重启或中断后结束，需要重新发起。'
            : extractGenerationError(generation.error_json)
      }
    } else {
      nextStepState = 'failed'
      nextAttemptState = 'failed'
      nextError = '调度器回执缺少输入或生成标识，无法确认结果。'
    }

    step.state = nextStepState
    attempt.state = nextAttemptState
    step.output = nextOutput
    attempt.output = nextOutput
    step.error = nextError
    attempt.error = nextError
    if (dispatch.route === 'task' && dispatch.inputId) {
      // Keep the real scheduler attempt linkage visible on the workflow attempt.
      attempt.schedulerAttemptId = (() => {
        const input = this.db
          .prepare('SELECT delivered_attempt_id FROM user_input_queue WHERE id = ?')
          .get(dispatch.inputId) as { delivered_attempt_id: string | null } | undefined
        return input?.delivered_attempt_id ?? (attempt.schedulerAttemptId ?? null)
      })()
    }

    const changed =
      oldStepState !== nextStepState ||
      oldAttemptState !== nextAttemptState ||
      oldOutput !== JSON.stringify(nextOutput ?? null) ||
      oldError !== nextError ||
      oldSchedulerAttemptId !== (attempt.schedulerAttemptId ?? null)
    if (!changed) return { changed: false }
    let event: RunEventInput | undefined
    if (nextStepState === 'running' && oldStepState !== 'running') {
      event = {
        kind: 'worker',
        stepId: step.stepId,
        attemptId: attempt.attemptId,
        text: `受控调度器已开始处理步骤 ${step.stepId}（正式执行尝试 ${attempt.attemptId}）`,
      }
    } else if (nextStepState === 'completed') {
      event = {
        kind: 'result',
        stepId: step.stepId,
        attemptId: attempt.attemptId,
        text: `受控调度器确认步骤 ${step.stepId} 已完成。`,
      }
    } else if (nextStepState === 'failed' || nextStepState === 'stopped') {
      event = {
        kind: nextStepState === 'stopped' ? 'stop' : 'failed',
        stepId: step.stepId,
        attemptId: attempt.attemptId,
        text: `步骤 ${step.stepId} ${nextStepState === 'stopped' ? '已停止' : '失败'}：${nextError ?? '未知原因'}`,
      }
    }
    return { changed: true, ...(event ? { event } : {}) }
  }

  private async syncRunLocked(runId: string): Promise<WorkflowRunRow> {
    const row = this.requireRunRow(runId)
    if (row.preview) return row
    const steps = parseJson<RunStep[]>(row.steps_json, [])
    const events: RunEventInput[] = []
    for (const step of steps) {
      if (!Array.isArray(step.attempts) || step.attempts.length === 0) continue
      const attempt = step.attempts[step.attempts.length - 1]!
      const synced = this.syncAttemptFromScheduler(row.state, step, attempt)
      if (synced.event) events.push(synced.event)
    }
    if (!['paused', 'stopped', 'rejected', 'canceled'].includes(row.state)) {
      await this.dispatchReadySteps(row, steps, events)
    }
    propagateBlockedSteps(steps, events)
    const nextState = ['paused', 'stopped', 'rejected', 'canceled'].includes(row.state)
      ? row.state
      : deriveRunState(steps)
    const endedAt =
      nextState === 'completed' || nextState === 'failed' || nextState === 'stopped'
        ? row.ended_at ?? nowIso()
        : null
    const firstFailed = steps.find((step) => step.state === 'failed')
    const nextError =
      nextState === 'completed'
        ? null
        : nextState === 'failed'
          ? firstFailed?.error ?? row.error ?? '受控调度器执行失败。'
          : row.error
    const changed =
      JSON.stringify(steps) !== row.steps_json ||
      nextState !== row.state ||
      (nextError ?? null) !== (row.error ?? null) ||
      (endedAt ?? null) !== (row.ended_at ?? null) ||
      events.length > 0
    if (!changed) return row
    const newRevision = this.persistRun(runId, row, steps, nextState, events, {
      endedAt,
      error: nextError,
    })
    this.emitRunUpdated(runId, newRevision, nextState, row.conversation_id)
    return this.requireRunRow(runId)
  }

  async syncRun(runId: string): Promise<Record<string, unknown>> {
    return this.withRunLock(runId, async () => {
      await this.syncRunLocked(runId)
      return mapWorkflowRunRow(this.requireRunRow(runId))
    })
  }

  async createWorkflowRun(
    workflowId: string,
    body: z.infer<typeof workflowRunSchema>,
  ): Promise<{
    runId: string
    revision: number
    state: string
    steps: RunStep[]
    preview: false
    executionMode: 'scheduler'
  }> {
    const workflow = this.requireWorkflowRow(workflowId)
    if (Number(body.expectedVersion) !== Number(workflow.version)) {
      throw versionConflict('工作流', workflowId, Number(body.expectedVersion), Number(workflow.version))
    }
    const conversation = requireStudioConversationRow(this.db, body.conversationId)
    if (conversation.state === 'canceled' || conversation.state === 'archived') {
      throw new ApiError(
        409,
        'CONVERSATION_READ_ONLY',
        '会话已取消或归档，不能作为工作流运行来源。',
        'The conversation is canceled or archived and cannot run workflows.',
        { conversationId: body.conversationId, state: conversation.state },
      )
    }
    const definitionSteps = parseJson<DefinitionStep[]>(workflow.steps_json, [])
    validateWorkflowGraph(definitionSteps)
    this.requireScheduler()

    const steps: RunStep[] = definitionSteps.map((step) => ({
      stepId: step.id,
      title: step.title,
      workerId: step.owner.id,
      owner: step.owner,
      projectId: step.projectId,
      dependsOn: [...step.dependsOn],
      gate: step.gate,
      state: 'pending',
      attempts: [],
      output: null,
      error: null,
    }))

    const members = this.db
      .prepare('SELECT project_id FROM work_conversation_members WHERE work_conversation_id = ?')
      .all(body.conversationId) as Array<{ project_id: string }>
    const memberProjects = new Set(members.map((member) => member.project_id))
    const missingProjects: Array<{ stepId: string; projectId: string }> = []
    for (const step of steps) {
      if (isGate(step)) continue
      const owner = step.owner
      if (!owner) continue
      const target = requireTargetRow(this.db, owner, `步骤 ${step.stepId}`)
      const routes = targetRoutes(target)
      const preferTask =
        (owner.kind === 'agent' || owner.kind === 'engine') && routes.includes('task')
      const route = preferTask ? 'task' : routes.includes('reply') ? 'reply' : null
      if (!route) {
        throw new ApiError(
          422,
          'ROUTE_UNSUPPORTED' as ErrorCode,
          `步骤 ${step.stepId} 的执行者 ${target.name} 不支持受控调度器可执行的 reply/task 路线。`,
          `Executor ${target.name} for step ${step.stepId} supports neither reply nor task routes.`,
          { stepId: step.stepId, target: owner },
        )
      }
      if (route === 'task' && step.projectId && !memberProjects.has(step.projectId)) {
        missingProjects.push({ stepId: step.stepId, projectId: step.projectId })
      }
    }
    if (missingProjects.length) {
      throw scopeError(
        `会话未关联步骤所需的项目（${missingProjects
          .map((item) => item.projectId)
          .join('、')}）。受控调度器不会自动扩展会话项目范围，请先在会话中加入项目后再运行。`,
        'The conversation does not include the projects required by some steps; add them before running.',
        { conversationId: body.conversationId, missingProjects },
      )
    }

    const now = nowIso()
    const runId = makeId('WF-R')
    const projectIds = parseJson<string[]>(workflow.project_ids_json, [])
    // Hold the per-run lock from insertion through initial dispatch so the
    // background runtime advancement loop cannot dispatch the same pending
    // steps concurrently with a stale conversation revision.
    return this.withRunLock(runId, async () => {
      this.db.transaction(() => {
        this.db
          .prepare(
            `INSERT INTO studio_workflow_runs(
              id, workflow_id, conversation_id, goal, space_id, space_version, definition_version,
              scope_json, workers_json, approval, execute, preview, preview_reason, state, revision,
              steps_json, summary, error, created_at, updated_at, started_at, ended_at
            ) VALUES (?, ?, ?, ?, NULL, NULL, ?, ?, ?, 'auto', 1, 0, NULL, 'queued', 1, ?, NULL, NULL, ?, ?, ?, NULL)`,
          )
          .run(
            runId,
            workflow.id,
            body.conversationId,
            workflow.goal ?? '',
            Number(workflow.version),
            JSON.stringify({ projectIds }),
            JSON.stringify({ mode: 'workflow' }),
            JSON.stringify(steps),
            now,
            now,
            now,
          )
      })

      const row = this.requireRunRow(runId)
      const events: RunEventInput[] = []
      await this.dispatchReadySteps(row, steps, events)
      propagateBlockedSteps(steps, events)
      const state = deriveRunState(steps)
      const endedAt = TERMINAL_RUN_STATES.has(state) ? nowIso() : null
      const firstFailed = steps.find((step) => step.state === 'failed')
      const error =
        state === 'failed'
          ? firstFailed?.error ?? '受控调度器未能派发任何步骤。'
          : null
      const summary = state === 'completed' ? this.summaryFromSteps(steps) : null
      this.db.transaction(() => {
        this.writeRunSnapshotRaw(runId, steps, state, error, endedAt, 1, summary)
        for (const event of events) {
          appendRunEvent(
            this.db,
            runId,
            1,
            event.kind,
            event.text,
            now,
            event.stepId ?? null,
            event.attemptId ?? null,
          )
        }
      })
      this.emitRunUpdated(runId, 1, state, body.conversationId)
      return {
        runId,
        revision: 1,
        state,
        steps,
        preview: false,
        executionMode: 'scheduler',
      }
    })
  }

  async getRun(runId: string): Promise<Record<string, unknown>> {
    return this.syncRun(runId)
  }

  async listWorkflowRuns(
    workflowId: string,
    query: z.infer<typeof listQuerySchema>,
  ): Promise<{ items: Array<Record<string, unknown>>; nextCursor: string | null }> {
    this.requireWorkflowRow(workflowId)
    const limit = query.limit
    const offset = query.cursor ? Number(query.cursor) : 0
    const rows = (
      limit === undefined
        ? (this.db
            .prepare('SELECT * FROM studio_workflow_runs WHERE workflow_id = ? ORDER BY created_at DESC, rowid DESC')
            .all(workflowId) as unknown as WorkflowRunRow[])
        : (this.db
            .prepare(
              'SELECT * FROM studio_workflow_runs WHERE workflow_id = ? ORDER BY created_at DESC, rowid DESC LIMIT ? OFFSET ?',
            )
            .all(workflowId, limit + 1, offset) as unknown as WorkflowRunRow[])
    )
    const items = [...rows]
    let nextCursor: string | null = null
    if (limit !== undefined && items.length > limit) {
      items.pop()
      nextCursor = String(offset + limit)
    }
    for (const item of items) {
      if (!item.preview) await this.syncRun(item.id)
    }
    return {
      items: items.map((item) => mapWorkflowRunRow(this.requireRunRow(item.id))),
      nextCursor,
    }
  }

  async getWorkflowRun(workflowId: string, runId: string): Promise<Record<string, unknown>> {
    const workflow = this.requireWorkflowRow(workflowId)
    const run = this.requireRunRow(runId)
    if (run.workflow_id !== workflow.id) throw notFound('工作流运行', runId)
    return this.syncRun(runId)
  }

  async listRunEvents(
    runId: string,
    query: z.infer<typeof eventsQuerySchema>,
  ): Promise<{ items: Array<Record<string, unknown>>; nextAfter: number }> {
    await this.syncRun(runId)
    this.requireRunRow(runId)
    const after = Number(query.after ?? 0)
    const limit = Number(query.limit ?? 100)
    const rows = this.db
      .prepare(
        `SELECT * FROM studio_workflow_run_events
         WHERE run_id = ? AND seq > ? ORDER BY seq ASC LIMIT ?`,
      )
      .all(runId, after, limit) as unknown as RunEventRow[]
    const items = rows.map(mapRunEventRow)
    const last = rows.length ? Number(rows[rows.length - 1]!.seq) : after
    return { items, nextAfter: last }
  }

  private async stopAttempts(
    row: WorkflowRunRow,
    steps: RunStep[],
    events: RunEventInput[],
  ): Promise<void> {
    const scheduler = this.studio ? this.requireScheduler() : null
    const scheduledStops = new Set<string>()
    if (scheduler?.conversations) {
      const activeWorkflowTasks: Array<{
        step: RunStep
        attempt: RunAttempt
        activeAttemptId: string
      }> = []
      for (const step of steps) {
        if (!['queued', 'running', 'waiting_reply', 'stopping'].includes(step.state)) continue
        const attempt = step.attempts?.[step.attempts.length - 1]
        if (!attempt?.dispatch || attempt.dispatch.route !== 'task' || !attempt.dispatch.inputId) {
          continue
        }
        const input = this.db
          .prepare('SELECT state, delivered_attempt_id FROM user_input_queue WHERE id = ?')
          .get(attempt.dispatch.inputId) as
          | { state: string; delivered_attempt_id: string | null }
          | undefined
        if (input?.delivered_attempt_id) {
          activeWorkflowTasks.push({
            step,
            attempt,
            activeAttemptId: input.delivered_attempt_id,
          })
        }
      }
      if (activeWorkflowTasks.length > 0) {
        const pendingRows = this.db
          .prepare("SELECT id FROM run_attempts WHERE work_conversation_id = ? AND outcome = 'pending'")
          .all(row.conversation_id) as Array<{ id: string }>
        const activeIds = pendingRows.map((item) => item.id)
        const workflowActiveIds = new Set(activeWorkflowTasks.map((item) => item.activeAttemptId))
        if (
          activeIds.length === workflowActiveIds.size &&
          activeIds.every((id) => workflowActiveIds.has(id))
        ) {
          try {
            const conversation = this.db
              .prepare('SELECT revision FROM work_conversations WHERE id = ?')
              .get(row.conversation_id) as { revision: number }
            await scheduler.conversations.performAction(row.conversation_id, {
              action: 'stop_current_run',
              attemptIds: activeIds,
              expectedConversationRevision: Number(conversation.revision),
              reason: '编排已停止',
            })
            for (const item of activeWorkflowTasks) {
              item.step.state = 'stopping'
              item.attempt.state = 'stopping'
              scheduledStops.add(item.attempt.attemptId)
              events.push({
                kind: 'stop',
                stepId: item.step.stepId,
                attemptId: item.attempt.attemptId,
                text: `已请求受控调度器停止尝试 ${item.activeAttemptId}，等待确认`,
              })
            }
          } catch (error) {
            events.push({
              kind: 'stop',
              text: `请求受控调度器停止执行尝试失败：${error instanceof Error ? error.message : String(error)}`,
            })
          }
        } else if (activeIds.length > 0) {
          for (const item of activeWorkflowTasks) {
            events.push({
              kind: 'stop',
              stepId: item.step.stepId,
              attemptId: item.attempt.attemptId,
              text: '会话中还有其它在途尝试；未发送可能波及其它会话任务的停止信号，此步骤保持正式运行状态。',
            })
          }
        }
      }
    }
    for (const step of steps) {
      if (!['queued', 'running', 'waiting_reply', 'stopping', 'dispatching'].includes(step.state)) {
        continue
      }
      const attempt = step.attempts?.[step.attempts.length - 1]
      if (!attempt) continue
      const dispatch = attempt.dispatch
      if (!dispatch) {
        if (attempt.state === 'dispatching') {
          step.state = 'stopped'
          step.error = '编排停止时尚未收到调度回执；不假定已执行。'
          attempt.state = 'stopped'
          attempt.error = step.error
        }
        continue
      }
      if (!scheduler) {
        events.push({
          kind: 'stop',
          stepId: step.stepId,
          attemptId: attempt.attemptId,
          text: `当前无法请求停止步骤 ${step.stepId} 的执行尝试。`,
        })
        continue
      }
      if (dispatch.route === 'reply' && dispatch.generationId) {
        try {
          const generation = this.db
            .prepare('SELECT state FROM studio_generations WHERE id = ?')
            .get(dispatch.generationId) as { state: string } | undefined
          if (generation && (generation.state === 'queued' || generation.state === 'streaming')) {
            const outcome = scheduler.studio.stopGeneration(row.conversation_id, dispatch.generationId, {
              reason: '编排已停止',
            })
            if (outcome.generation.state === 'stopped') {
              step.state = 'stopped'
              step.error = '受控回复生成已停止。'
              attempt.state = 'stopped'
              attempt.error = step.error
              events.push({
                kind: 'stop',
                stepId: step.stepId,
                attemptId: attempt.attemptId,
                text: `已停止回复生成 ${dispatch.generationId}`,
              })
            } else {
              step.state = 'stopping'
              attempt.state = 'stopping'
              events.push({
                kind: 'stop',
                stepId: step.stepId,
                attemptId: attempt.attemptId,
                text: `已请求受控生成器停止生成 ${dispatch.generationId}，等待确认`,
              })
            }
          }
        } catch (error) {
          events.push({
            kind: 'stop',
            stepId: step.stepId,
            attemptId: attempt.attemptId,
            text: `停止回复生成失败：${error instanceof Error ? error.message : String(error)}`,
          })
        }
        continue
      }
      if (dispatch.route === 'task' && dispatch.inputId) {
        const input = this.db
          .prepare('SELECT * FROM user_input_queue WHERE id = ?')
          .get(dispatch.inputId) as
          | {
              state: string
              revision: number
              delivery_stage: string
              delivered_attempt_id: string | null
            }
          | undefined
        if (!input) continue
        if (input.state === 'queued' && input.delivery_stage === 'idle' && scheduler.conversations) {
          try {
            const canceled = scheduler.conversations.deleteInput(dispatch.inputId, {
              revision: Number(input.revision),
            })
            if (canceled.input.state === 'canceled') {
              step.state = 'stopped'
              step.error = '已撤回排队中的受控任务输入。'
              attempt.state = 'stopped'
              attempt.error = step.error
              events.push({
                kind: 'stop',
                stepId: step.stepId,
                attemptId: attempt.attemptId,
                text: `已撤回排队中的受控调度器输入 ${dispatch.inputId}`,
              })
            }
          } catch (error) {
            events.push({
              kind: 'stop',
              stepId: step.stepId,
              attemptId: attempt.attemptId,
              text: `撤回排队输入失败：${error instanceof Error ? error.message : String(error)}`,
            })
          }
          continue
        }
        if (input.delivered_attempt_id && scheduler.conversations) {
          if (scheduledStops.has(attempt.attemptId)) continue
          const active = this.db
            .prepare('SELECT outcome FROM run_attempts WHERE id = ?')
            .get(input.delivered_attempt_id) as { outcome: string } | undefined
          if (active?.outcome === 'pending' && !scheduledStops.has(attempt.attemptId)) {
            events.push({
              kind: 'stop',
              stepId: step.stepId,
              attemptId: attempt.attemptId,
              text: '受控调度器中的执行尝试仍在运行，请等待同步确认或另行处理该会话。',
            })
          }
        }
      }
    }
  }

  async applyRunAction(
    runId: string,
    body: z.infer<typeof runActionSchema>,
  ): Promise<{ runId: string; revision: number; state: string }> {
    return this.withRunLock(runId, async () => {
      await this.syncRunLocked(runId)
      const row = this.requireRunRow(runId)
      if (Number(body.revision) !== Number(row.revision)) {
        throw new ApiError(
          409,
          'VERSION_CONFLICT',
          `运行版本已变化（当前 ${row.revision}）。`,
          'The workflow run revision is stale.',
          {
            runId,
            expectedRevision: Number(body.revision),
            currentRevision: Number(row.revision),
          },
        )
      }
      if (row.preview) {
        throw new ApiError(
          422,
          'INVALID_STATE_TRANSITION',
          '这是规则预演计划，不会派发或执行；不支持运行控制动作。',
          'This is a rule preview plan with no dispatch or execution; run actions are unavailable.',
          { runId, state: row.state },
        )
      }
      const action = body.action
      if (
        TERMINAL_RUN_STATES.has(row.state) &&
        !(action === 'retry' && row.state === 'failed')
      ) {
        throw new ApiError(
          422,
          'INVALID_STATE_TRANSITION',
          `运行已处于终态 ${row.state}，不能再执行动作 ${action}。`,
          `The run is already terminal (${row.state}); action ${action} is not allowed.`,
          { runId, state: row.state, action },
        )
      }
      const steps = parseJson<RunStep[]>(row.steps_json, [])
      const now = nowIso()
      const events: RunEventInput[] = []
      let state = row.state
      let endedAt = row.ended_at
      let error = row.error
      let eventKind = action
      let eventStepId: string | null = null
      let eventAttemptId: string | null = null
      let eventText = body.reason ?? action

      const requireStepAndAttempt = () => {
        if (!body.stepId) {
          throw validationError(
            `动作 ${action} 必须提供 stepId。`,
            `Action ${action} requires stepId.`,
            { field: 'stepId', action },
          )
        }
        const step = steps.find((candidate) => candidate.stepId === body.stepId)
        if (!step) throw notFound('工作流步骤', body.stepId)
        if (!body.attemptId) {
          throw validationError(
            `动作 ${action} 必须提供 attemptId。`,
            `Action ${action} requires attemptId.`,
            { field: 'attemptId', action, stepId: body.stepId },
          )
        }
        const attempts = Array.isArray(step.attempts) ? step.attempts : []
        const current = attempts[attempts.length - 1]
        if (!current || current.attemptId !== body.attemptId) {
          throw new ApiError(
            409,
            'ATTEMPT_STALE',
            `步骤 ${step.stepId} 的尝试 ${body.attemptId} 已过期或不是当前尝试。`,
            `Attempt ${body.attemptId} is stale or not the current attempt for step ${step.stepId}.`,
            {
              runId,
              stepId: step.stepId,
              attemptId: body.attemptId,
              currentAttemptId: current?.attemptId ?? null,
            },
          )
        }
        return { step, attempt: current }
      }

      if (action === 'message') {
        if (!body.message) {
          throw validationError('动作 message 必须提供 message。', 'Action message requires message.', {
            field: 'message',
            action,
          })
        }
        const { step, attempt } = requireStepAndAttempt()
        if (step.state !== 'running' && step.state !== 'waiting_reply') {
          throw new ApiError(
            422,
            'INVALID_STATE_TRANSITION',
            `步骤 ${step.stepId} 当前状态 ${step.state} 不能接收补充消息。`,
            `Step ${step.stepId} in state ${step.state} cannot accept a message.`,
            { runId, stepId: step.stepId, state: step.state },
          )
        }
        const dispatch = attempt.dispatch
        if (!dispatch || dispatch.route !== 'task' || !dispatch.inputId) {
          throw new ApiError(
            422,
            'CAPABILITY_UNSUPPORTED',
            '当前步骤使用普通回复路线，受控调度器不支持向该生成插话，未发送消息。',
            'This step uses the reply route; the controlled scheduler cannot steer that generation.',
            { runId, stepId: step.stepId, route: dispatch?.route ?? null },
          )
        }
        const inputRow = this.db
          .prepare('SELECT delivered_attempt_id, state FROM user_input_queue WHERE id = ?')
          .get(dispatch.inputId) as
          | { delivered_attempt_id: string | null; state: string }
          | undefined
        const schedulerAttemptId = inputRow?.delivered_attempt_id ?? null
        if (!schedulerAttemptId) {
          throw new ApiError(
            422,
            'INVALID_STATE_TRANSITION',
            '步骤尚未进入可插话的正式执行尝试，未发送消息。',
            'The step has no active scheduler attempt to steer.',
            { runId, stepId: step.stepId, inputId: dispatch.inputId, state: inputRow?.state ?? null },
          )
        }
        const activeAttempt = this.db
          .prepare('SELECT outcome FROM run_attempts WHERE id = ?')
          .get(schedulerAttemptId) as { outcome: string } | undefined
        if (!activeAttempt || activeAttempt.outcome !== 'pending') {
          throw new ApiError(
            409,
            'VERSION_CONFLICT',
            '目标执行尝试已结束或已更换，未投递插话；请刷新运行后重试。',
            'The target scheduler attempt ended or changed; the steer was not delivered.',
            { runId, stepId: step.stepId, schedulerAttemptId },
          )
        }
        const { studio } = this.requireScheduler()
        const owner = step.owner
        if (!owner) {
          throw validationError('步骤缺少执行者定义。', 'Step is missing an owner.')
        }
        const conversation = this.db
          .prepare('SELECT revision FROM work_conversations WHERE id = ?')
          .get(row.conversation_id) as { revision: number }
        const result = await studio.submitInput(row.conversation_id, {
          expectedConversationRevision: Number(conversation.revision),
          input: {
            clientId: makeId('WFMSG'),
            body: body.message,
            target: { kind: owner.kind, id: owner.id, version: owner.version },
            route: 'task',
            intent: 'inspect',
            timing: 'steer',
            targetAttemptId: schedulerAttemptId,
            projectIds: [step.projectId ?? ''],
          },
        })
        if (result.receipt.route !== 'task' || result.receipt.effectiveTiming !== 'steer') {
          throw new ApiError(
            422,
            'CAPABILITY_UNSUPPORTED',
            '受控调度器未接受插话时机，消息未投递。',
            'The controlled scheduler did not accept steering timing.',
          )
        }
        if (!Array.isArray(attempt.messages)) attempt.messages = []
        attempt.messages.push({ role: 'user', text: body.message, time: now })
        eventKind = 'message'
        eventStepId = step.stepId
        eventAttemptId = attempt.attemptId
        eventText = `已通过受控调度器提交插话：${body.message}`
      } else if (action === 'retry') {
        const { step, attempt } = requireStepAndAttempt()
        if (row.state === 'paused') {
          throw new ApiError(
            422,
            'INVALID_STATE_TRANSITION',
            `运行当前状态 ${row.state} 不能重试步骤。`,
            `Run in state ${row.state} cannot retry a step.`,
            { runId, state: row.state },
          )
        }
        if (step.state !== 'failed' && attempt.state !== 'failed') {
          throw new ApiError(
            422,
            'INVALID_STATE_TRANSITION',
            `只有失败的步骤可以重试（当前 ${step.state}）。`,
            `Only failed steps can be retried (current state ${step.state}).`,
            { runId, stepId: step.stepId, state: step.state },
          )
        }
        for (const other of steps) {
          if (other.state === 'skipped' && (other.error ?? '').includes('上游步骤')) {
            other.state = 'pending'
            other.error = null
          }
        }
        const nextAttempt = makeAttempt('dispatching')
        nextAttempt.dispatchStartedAt = now
        nextAttempt.inputs = Array.isArray(attempt.inputs) ? [...attempt.inputs] : []
        if (body.message) {
          nextAttempt.messages.push({ role: 'user', text: body.message, time: now })
        }
        step.attempts.push(nextAttempt)
        step.state = 'queued'
        step.error = null
        step.output = null
        error = null
        await this.submitStepAttempt(row, step, nextAttempt, steps, events, body.message)
        await this.dispatchReadySteps({ ...row, state: 'running' }, steps, events)
        propagateBlockedSteps(steps, events)
        state = deriveRunState(steps)
        endedAt = TERMINAL_RUN_STATES.has(state) ? (row.ended_at ?? now) : null
        if (state === 'failed') {
          error = steps.find((item) => item.state === 'failed')?.error ?? row.error
        }
        eventKind = 'retry'
        eventStepId = step.stepId
        eventAttemptId = nextAttempt.attemptId
        eventText = body.message
          ? `重试步骤 ${step.stepId} 并提交受控调度器：${body.message}`
          : `重试步骤 ${step.stepId} 并提交受控调度器`
      } else if (action === 'pause') {
        if (!['running', 'planning', 'queued'].includes(row.state)) {
          throw new ApiError(
            422,
            'INVALID_STATE_TRANSITION',
            `运行当前状态 ${row.state} 不能暂停。`,
            `Run in state ${row.state} cannot be paused.`,
            { runId, state: row.state },
          )
        }
        state = 'paused'
        eventKind = 'pause'
        eventText =
          body.reason ??
          '已暂停编排：不再派发新步骤；已在途的受控调度器尝试继续运行，不会被标记为已停止。'
      } else if (action === 'resume') {
        if (row.state !== 'paused') {
          throw new ApiError(
            422,
            'INVALID_STATE_TRANSITION',
            `运行当前状态 ${row.state} 不能恢复。`,
            `Run in state ${row.state} cannot be resumed.`,
            { runId, state: row.state },
          )
        }
        state = deriveRunState(steps)
        await this.dispatchReadySteps({ ...row, state }, steps, events)
        propagateBlockedSteps(steps, events)
        state = deriveRunState(steps)
        if (state === 'failed') {
          error = steps.find((item) => item.state === 'failed')?.error ?? row.error
        }
        eventKind = 'resume'
        eventText = body.reason ?? '已恢复编排并重新检查可派发步骤'
      } else if (action === 'stop') {
        state = 'stopped'
        endedAt = now
        for (const step of steps) {
          if (step.state === 'pending') {
            step.state = 'stopped'
            step.error = '编排已停止，未派发该步骤。'
          } else if (step.state === 'waiting_decision') {
            step.state = 'stopped'
            step.error = '编排已停止，未作出审批决定。'
            for (const attempt of step.attempts ?? []) {
              if (attempt.state === 'waiting_decision') attempt.state = 'stopped'
            }
          }
        }
        await this.stopAttempts({ ...row, state: 'stopped' }, steps, events)
        eventKind = 'stop'
        eventText = body.reason ?? '已停止编排；仅记录停止回执，不代表在途尝试已结束'
      } else if (action === 'approve' || action === 'reject') {
        const { step, attempt } = requireStepAndAttempt()
        if (row.state === 'paused') {
          throw new ApiError(
            422,
            'INVALID_STATE_TRANSITION',
            '运行已暂停，请先恢复再处理审批门。',
            'The run is paused; resume it before deciding the gate.',
            { runId, state: row.state },
          )
        }
        if (!isGate(step) || step.state !== 'waiting_decision') {
          throw new ApiError(
            422,
            'INVALID_STATE_TRANSITION',
            `步骤 ${step.stepId} 不是等待中的人工审批门。`,
            `Step ${step.stepId} is not a waiting decision gate.`,
            { runId, stepId: step.stepId, state: step.state, gate: isGate(step) },
          )
        }
        eventStepId = step.stepId
        eventAttemptId = attempt.attemptId
        if (action === 'approve') {
          const output = { decision: 'approved', reason: body.reason ?? null, decidedAt: now }
          step.state = 'completed'
          step.output = output
          step.error = null
          attempt.state = 'completed'
          attempt.output = output
          attempt.error = null
          state = deriveRunState(steps)
          await this.dispatchReadySteps({ ...row, state: 'running' }, steps, events)
          propagateBlockedSteps(steps, events)
          state = deriveRunState(steps)
          endedAt = TERMINAL_RUN_STATES.has(state) ? now : null
          if (state === 'failed') {
            error = steps.find((item) => item.state === 'failed')?.error ?? row.error
          } else if (state === 'completed') {
            error = null
          }
          eventKind = 'approve'
          eventText = body.reason ?? `批准步骤 ${step.stepId}，后继步骤由受控调度器正式派发`
        } else {
          const output = { decision: 'rejected', reason: body.reason ?? null, decidedAt: now }
          step.state = 'rejected'
          step.output = output
          step.error = null
          attempt.state = 'rejected'
          attempt.output = output
          attempt.error = null
          for (const other of steps) {
            if (other === step) continue
            if (other.state === 'pending') {
              other.state = 'stopped'
              other.error = '审批门退回，未派发下游步骤。'
            }
          }
          await this.stopAttempts({ ...row, state: 'stopped' }, steps, events)
          state = 'stopped'
          endedAt = now
          error = body.reason ?? 'rejected'
          eventKind = 'reject'
          eventText = body.reason ?? `退回步骤 ${step.stepId}`
        }
      }

      const newRevision = this.persistRun(runId, row, steps, state, [{
        kind: eventKind,
        ...(eventStepId ? { stepId: eventStepId } : {}),
        ...(eventAttemptId ? { attemptId: eventAttemptId } : {}),
        text: eventText,
      }, ...events], { endedAt, error })
      this.emitRunUpdated(runId, newRevision, state, row.conversation_id)
      return { runId, revision: newRevision, state }
    })
  }

  // ---- automations --------------------------------------------------------

  private requireAutomationRow(automationId: string): AutomationRow {
    const row = this.db.prepare('SELECT * FROM studio_automations WHERE id = ?').get(automationId) as
      | AutomationRow
      | undefined
    if (!row) throw notFound('定时任务', automationId)
    return row
  }

  private normalizeAutomationSsh(input: AutomationSshConfigInput): AutomationSshConfig {
    if (!this.sshRuntime) {
      throw new ApiError(
        503,
        'CAPABILITY_UNSUPPORTED',
        'SSH 运行时当前不可用，无法配置 SSH 远程调度。',
        'SSH runtime is currently unavailable, so remote SSH scheduling cannot be configured.',
      )
    }
    let project: ReturnType<WorkflowSshRuntimePort['getRemoteProject']>
    try {
      project = this.sshRuntime.getRemoteProject(input.projectId)
    } catch (error) {
      if (error instanceof ApiError && error.code === 'RESOURCE_NOT_FOUND') {
        throw validationError(
          `SSH 调度引用的远程项目 ${input.projectId} 不存在。`,
          `Remote project ${input.projectId} for SSH scheduling was not found.`,
          { field: 'ssh.projectId' },
        )
      }
      throw error
    }
    if (project.enabled === false) {
      throw validationError(
        `SSH 调度引用的远程项目 ${input.projectId} 已停用。`,
        `Remote project ${input.projectId} for SSH scheduling is disabled.`,
        { field: 'ssh.projectId' },
      )
    }
    let host: ReturnType<WorkflowSshRuntimePort['getHost']>
    try {
      host = this.sshRuntime.getHost(project.hostId)
    } catch (error) {
      if (error instanceof ApiError && error.code === 'RESOURCE_NOT_FOUND') {
        throw validationError(
          `SSH 调度引用的远程项目对应的主机 ${project.hostId} 不存在。`,
          `SSH host ${project.hostId} for the remote project was not found.`,
          { field: 'ssh.projectId' },
        )
      }
      throw error
    }
    if (host.supported === false || host.authSupported === false) {
      throw validationError(
        `SSH 主机 ${host.name ?? project.hostId} 的认证方式当前不受支持。`,
        `SSH host ${host.name ?? project.hostId} uses an unsupported authentication mode.`,
        { field: 'ssh.projectId' },
      )
    }
    const rawWorktree = typeof input.worktreeId === 'string' ? input.worktreeId.trim() : ''
    const rawRemote = typeof input.remotePath === 'string' ? input.remotePath.trim() : ''
    if (rawWorktree && rawRemote) {
      throw validationError(
        'SSH 调度的 worktreeId 与 remotePath 只能提供一个。',
        'SSH scheduling accepts either worktreeId or remotePath, not both.',
        { field: 'ssh.worktreeId' },
      )
    }
    if (/[\u0000-\u001f\u007f]/.test(rawWorktree) || /[\u0000-\u001f\u007f]/.test(rawRemote)) {
      throw validationError(
        'SSH 调度的远程路径不能包含控制字符。',
        'SSH scheduling paths must not contain control characters.',
        { field: rawWorktree ? 'ssh.worktreeId' : 'ssh.remotePath' },
      )
    }
    if (rawRemote && !rawRemote.startsWith('/')) {
      throw validationError(
        'SSH 调度的 remotePath 必须是远程绝对路径（以 / 开头）。',
        'The SSH scheduling remotePath must be an absolute remote POSIX path.',
        { field: 'ssh.remotePath' },
      )
    }
    return {
      projectId: input.projectId,
      engine: input.engine,
      worktreeId: rawWorktree || null,
      remotePath: rawRemote || null,
      approval: input.approval !== false,
      maxConcurrent: input.maxConcurrent ?? 1,
    }
  }

  private normalizeAutomation(
    input: {
      name: string
      owner: TargetKey
      spaceId: string | null
      projectIds: string[]
      instruction: string
      schedule: AutomationSchedule
      at: string
      weekday: number | null
      rrule: string | null
      dtstart: string | null
      timeZone: string
      enabled: boolean
      precheck: PrecheckConfig | null
      timeout: number
      reuse: boolean
      retryMax: number
      retryBackoffSec: number
      sessionPermission: StudioSessionPermissionMode | null
      ssh: AutomationSshConfigInput | null
    },
  ): NormalizedAutomation {
    if (!isValidTimeZone(input.timeZone)) {
      throw validationError(
        `无效的 IANA 时区：${input.timeZone}。`,
        `Invalid IANA time zone: ${input.timeZone}.`,
        { field: 'timeZone', value: input.timeZone },
      )
    }
    let weekday: number | null = null
    let at = input.at
    let rrule: string | null = null
    let dtstart: string | null = null
    if (input.schedule === 'custom') {
      const rawRule = input.rrule?.trim() ?? ''
      if (!rawRule) {
        throw validationError(
          'custom 调度必须提供 rrule（RFC 5545 RRULE）。',
          'custom schedules require an RFC 5545 rrule.',
          { field: 'rrule' },
        )
      }
      const parsedRule = parseRruleText(rawRule)
      if (!parsedRule.ok) {
        throw validationError(`无效的 rrule：${parsedRule.reason}`, `Invalid rrule: ${parsedRule.reason}`, {
          field: 'rrule',
        })
      }
      rrule = parsedRule.value.rrule
      const rawStart = input.dtstart?.trim() ?? ''
      if (rawStart) {
        if (!isValidRruleStart(rawStart)) {
          throw validationError('dtstart 必须是有效的 ISO 时间。', 'dtstart must be a valid ISO timestamp.', {
            field: 'dtstart',
          })
        }
        dtstart = new Date(Date.parse(rawStart)).toISOString()
      } else {
        dtstart = nowIso()
      }
      at =
        parsedRule.value.displayAt ??
        (/^([01]\d|2[0-3]):[0-5]\d$/.test(input.at) ? input.at : deriveRruleDisplayAt(rrule))
      weekday = null
    } else {
      if (!/^([01]\d|2[0-3]):[0-5]\d$/.test(at)) {
        throw validationError('at 必须是 HH:MM（24 小时制）。', 'at must be HH:MM (24-hour).', { field: 'at' })
      }
      if (input.schedule === 'weekly') {
        if (input.weekday === null || input.weekday === undefined) {
          throw validationError(
            'weekly 调度必须提供 weekday（0–7）。',
            'weekly schedules require weekday (0–7).',
            { field: 'weekday' },
          )
        }
        weekday = Number(input.weekday)
      }
    }
    requireTargetRow(this.db, input.owner, '定时任务负责人')
    let spaceProjects: string[] | null = null
    if (input.spaceId) {
      const space = getSpace(this.db, input.spaceId)
      if (!space) throw notFound('协作空间', input.spaceId)
      spaceProjects = space.projectIds
    }
    const projectIds = Array.from(new Set(input.projectIds))
    if (spaceProjects) {
      const outside = projectIds.filter((projectId) => !spaceProjects!.includes(projectId))
      if (outside.length) {
        throw scopeError(
          '部分项目不属于指定空间。',
          'Some projects do not belong to the specified space.',
          { spaceId: input.spaceId, projectIds: outside },
        )
      }
    }
    const projectRows = getProjectRows(this.db, projectIds)
    const missing = projectIds.filter((projectId) => !projectRows.has(projectId))
    if (missing.length) {
      throw scopeError('指定的项目不存在。', 'Some specified projects were not found.', {
        projectIds: missing,
      })
    }
    const timeout = Number(input.timeout ?? input.precheck?.timeout ?? 60)
    if (!Number.isInteger(timeout) || timeout < 1 || timeout > 3600) {
      throw validationError('timeout 必须在 1–3600 秒之间。', 'timeout must be between 1 and 3600 seconds.', {
        field: 'timeout',
      })
    }
    const retryMax = Number(input.retryMax ?? 0)
    if (!Number.isInteger(retryMax) || retryMax < 0 || retryMax > 5) {
      throw validationError(
        'retryMax 必须在 0–5 次之间。',
        'retryMax must be an integer between 0 and 5.',
        { field: 'retryMax' },
      )
    }
    const retryBackoffSec = Number(input.retryBackoffSec ?? 60)
    if (!Number.isInteger(retryBackoffSec) || retryBackoffSec < 1 || retryBackoffSec > 3600) {
      throw validationError(
        'retryBackoffSec 必须在 1–3600 秒之间。',
        'retryBackoffSec must be an integer between 1 and 3600 seconds.',
        { field: 'retryBackoffSec' },
      )
    }
    let precheck: PrecheckConfig | null = null
    if (input.precheck) {
      precheck = {
        ...(input.precheck.command ? { command: input.precheck.command } : {}),
        ...(input.precheck.timeout !== undefined ? { timeout: input.precheck.timeout } : {}),
      }
    }
    let sessionPermission: StudioSessionPermissionMode | null = null
    if (input.sessionPermission !== null && input.sessionPermission !== undefined) {
      if (!isStudioSessionPermissionMode(input.sessionPermission)) {
        throw validationError(
          'sessionPermission 必须是 ask、accept_edits、approve_for_me 或 full_access。',
          'sessionPermission must be ask, accept_edits, approve_for_me or full_access.',
          { field: 'sessionPermission' },
        )
      }
      sessionPermission = input.sessionPermission
    }
    const ssh = input.ssh ? this.normalizeAutomationSsh(input.ssh) : null
    return {
      name: input.name,
      owner: { kind: input.owner.kind, id: input.owner.id, version: Number(input.owner.version) },
      spaceId: input.spaceId,
      projectIds,
      instruction: input.instruction,
      schedule: input.schedule,
      at,
      weekday,
      rrule,
      dtstart,
      timeZone: input.timeZone,
      enabled: input.enabled,
      precheck,
      timeout,
      reuse: input.reuse,
      retryMax,
      retryBackoffSec,
      sessionPermission,
      ssh,
    }
  }

  createAutomation(body: z.infer<typeof createAutomationSchema>): { item: AutomationItem } {
    let projectIds = body.projectIds
    if (projectIds === undefined) {
      if (body.spaceId) {
        const space = getSpace(this.db, body.spaceId)
        if (!space) throw notFound('协作空间', body.spaceId)
        projectIds = [...space.projectIds]
      } else {
        projectIds = []
      }
    }
    const precheck = body.precheck === undefined ? null : body.precheck
    const normalized = this.normalizeAutomation({
      name: body.name,
      owner: { kind: body.owner.kind, id: body.owner.id, version: Number(body.owner.version) },
      spaceId: body.spaceId ?? null,
      projectIds: projectIds ?? [],
      instruction: body.instruction,
      schedule: body.schedule,
      at: body.at ?? '',
      weekday: body.weekday ?? null,
      rrule: body.rrule ?? null,
      dtstart: body.dtstart ?? null,
      timeZone: body.timeZone,
      enabled: body.enabled ?? true,
      precheck,
      timeout: body.timeout ?? precheck?.timeout ?? 60,
      reuse: body.reuse ?? false,
      retryMax: body.retryMax ?? 0,
      retryBackoffSec: body.retryBackoffSec ?? 60,
      sessionPermission: body.sessionPermission ?? null,
      ssh: body.ssh ?? null,
    })
    const now = nowIso()
    const next = computeNextRunAt(normalized, new Date())
    const id = makeId('AU')
    this.db
      .prepare(
        `INSERT INTO studio_automations(
          id, name, owner_json, space_id, project_ids_json, instruction, schedule, at_time, weekday,
          rrule, dtstart, time_zone, enabled, precheck_json, timeout_sec, reuse, retry_max,
          retry_backoff_sec, session_permission, ssh_json, version, next_run_at, last_run_at, created_at, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 1, ?, NULL, ?, ?)`,
      )
      .run(
        id,
        normalized.name,
        JSON.stringify(normalized.owner),
        normalized.spaceId,
        JSON.stringify(normalized.projectIds),
        normalized.instruction,
        normalized.schedule,
        normalized.at,
        normalized.weekday,
        normalized.rrule,
        normalized.dtstart,
        normalized.timeZone,
        normalized.enabled ? 1 : 0,
        normalized.precheck === null ? null : JSON.stringify(normalized.precheck),
        normalized.timeout,
        normalized.reuse ? 1 : 0,
        normalized.retryMax,
        normalized.retryBackoffSec,
        normalized.sessionPermission,
        normalized.ssh === null ? null : JSON.stringify(normalized.ssh),
        next,
        now,
        now,
      )
    return { item: mapAutomationItem(this.requireAutomationRow(id)) }
  }

  listAutomations(query: z.infer<typeof listQuerySchema>): {
    items: AutomationItem[]
    nextCursor: string | null
  } {
    const limit = query.limit
    const offset = query.cursor ? Number(query.cursor) : 0
    const rows = (
      limit === undefined
        ? (this.db
            .prepare('SELECT * FROM studio_automations ORDER BY created_at DESC, rowid DESC')
            .all() as unknown as AutomationRow[])
        : (this.db
            .prepare('SELECT * FROM studio_automations ORDER BY created_at DESC, rowid DESC LIMIT ? OFFSET ?')
            .all(limit + 1, offset) as unknown as AutomationRow[])
    )
    const items = [...rows]
    let nextCursor: string | null = null
    if (limit !== undefined && items.length > limit) {
      items.pop()
      nextCursor = String(offset + limit)
    }
    return { items: items.map(mapAutomationItem), nextCursor }
  }

  getAutomation(automationId: string): { item: AutomationItem } {
    return { item: mapAutomationItem(this.requireAutomationRow(automationId)) }
  }

  updateAutomation(
    automationId: string,
    body: z.infer<typeof updateAutomationSchema>,
  ): { item: AutomationItem } {
    const row = this.requireAutomationRow(automationId)
    if (Number(body.expectedVersion) !== Number(row.version)) {
      throw versionConflict('定时任务', automationId, Number(body.expectedVersion), Number(row.version))
    }
    const existingPrecheck = parseJson<PrecheckConfig | null>(row.precheck_json, null)
    const merged = {
      name: body.name ?? row.name,
      owner: body.owner
        ? { kind: body.owner.kind, id: body.owner.id, version: Number(body.owner.version) }
        : parseJson<TargetKey>(row.owner_json, { kind: 'bot', id: '', version: 0 }),
      spaceId: body.spaceId !== undefined ? body.spaceId : row.space_id,
      projectIds: body.projectIds !== undefined
        ? body.projectIds
        : parseJson<string[]>(row.project_ids_json, []),
      instruction: body.instruction ?? row.instruction,
      schedule: body.schedule ?? row.schedule,
      at: body.at ?? row.at_time,
      weekday: body.weekday !== undefined
        ? body.weekday
        : row.weekday === null
          ? null
          : Number(row.weekday),
      rrule: body.rrule !== undefined ? body.rrule : (row.rrule ?? null),
      dtstart:
        body.dtstart !== undefined
          ? body.dtstart
          : (body.schedule === 'custom' || body.rrule !== undefined) &&
              body.rrule !== undefined &&
              body.rrule !== row.rrule
            ? null
            : (row.dtstart ?? null),
      timeZone: body.timeZone ?? row.time_zone,
      enabled: body.enabled ?? Boolean(row.enabled),
      precheck: body.precheck !== undefined ? body.precheck : existingPrecheck,
      timeout: body.timeout ?? body.precheck?.timeout ?? Number(row.timeout_sec),
      reuse: body.reuse ?? Boolean(row.reuse),
      retryMax: body.retryMax ?? Number(row.retry_max ?? 0),
      retryBackoffSec: body.retryBackoffSec ?? Number(row.retry_backoff_sec ?? 60),
      sessionPermission:
        body.sessionPermission !== undefined
          ? body.sessionPermission
          : isStudioSessionPermissionMode(row.session_permission)
            ? row.session_permission
            : null,
      ssh:
        body.ssh !== undefined
          ? body.ssh
          : parseAutomationSsh(row.ssh_json ?? null),
    }
    const normalized = this.normalizeAutomation(merged)
    const now = nowIso()
    const next = computeNextRunAt(normalized, new Date())
    const nextVersion = Number(row.version) + 1
    this.db.transaction(() => {
      const result = this.db
        .prepare(
          `UPDATE studio_automations
           SET name = ?, owner_json = ?, space_id = ?, project_ids_json = ?, instruction = ?,
               schedule = ?, at_time = ?, weekday = ?, rrule = ?, dtstart = ?, time_zone = ?,
               enabled = ?, precheck_json = ?, timeout_sec = ?, reuse = ?, retry_max = ?,
               retry_backoff_sec = ?, session_permission = ?, ssh_json = ?, version = ?, next_run_at = ?, updated_at = ?
           WHERE id = ? AND version = ?`,
        )
        .run(
          normalized.name,
          JSON.stringify(normalized.owner),
          normalized.spaceId,
          JSON.stringify(normalized.projectIds),
          normalized.instruction,
          normalized.schedule,
          normalized.at,
          normalized.weekday,
          normalized.rrule,
          normalized.dtstart,
          normalized.timeZone,
          normalized.enabled ? 1 : 0,
          normalized.precheck === null ? null : JSON.stringify(normalized.precheck),
          normalized.timeout,
          normalized.reuse ? 1 : 0,
          normalized.retryMax,
          normalized.retryBackoffSec,
          normalized.sessionPermission,
          normalized.ssh === null ? null : JSON.stringify(normalized.ssh),
          nextVersion,
          next,
          now,
          automationId,
          body.expectedVersion,
        )
      if (Number(result.changes) === 0) {
        const current = this.requireAutomationRow(automationId)
        throw versionConflict('定时任务', automationId, Number(body.expectedVersion), Number(current.version))
      }
      if (!normalized.enabled) {
        this.cancelPendingAutomationRetries(automationId, '定时任务已停用，取消计划中的自动重试。', now)
      } else if (normalized.retryMax <= 0) {
        this.cancelPendingAutomationRetries(automationId, '定时任务已关闭自动重试，取消计划中的自动重试。', now)
      } else {
        this.db
          .prepare(
            `UPDATE studio_automation_runs
             SET state = 'canceled', error = ?, ended_at = COALESCE(ended_at, ?), updated_at = ?
             WHERE automation_id = ? AND state = 'retry_scheduled' AND retry_attempt > ?`,
          )
          .run('自动重试次数超过任务新的重试上限，已取消。', now, now, automationId, normalized.retryMax)
      }
    })
    return { item: mapAutomationItem(this.requireAutomationRow(automationId)) }
  }

  deleteAutomation(automationId: string, expectedVersion?: number): { removed: true; id: string } {
    const row = this.requireAutomationRow(automationId)
    if (expectedVersion !== undefined && Number(expectedVersion) !== Number(row.version)) {
      throw versionConflict('定时任务', automationId, Number(expectedVersion), Number(row.version))
    }
    const activeRuns = this.db
      .prepare(
        `SELECT id, state FROM studio_automation_runs
         WHERE automation_id = ? AND state IN ('queued','running','dispatching','retry_scheduled','awaiting_approval')
         ORDER BY created_at ASC, rowid ASC`,
      )
      .all(automationId) as Array<{ id: string; state: string }>
    if (activeRuns.length > 0) {
      throw new ApiError(
        409,
        'RESOURCE_IN_USE',
        '定时任务仍有活动运行，无法删除；请等待运行完成或先停止后再删除。',
        'The automation still has active runs and cannot be deleted; wait for completion or stop them first.',
        {
          automationId,
          activeRunIds: activeRuns.map((run) => run.id),
          activeStates: activeRuns.map((run) => run.state),
        },
      )
    }
    this.db.transaction(() => {
      this.db.prepare('DELETE FROM studio_automation_runs WHERE automation_id = ?').run(automationId)
      this.db.prepare('DELETE FROM studio_automations WHERE id = ?').run(automationId)
    })
    return { removed: true, id: automationId }
  }

  private automationDefFromRow(row: AutomationRow): NextRunInput {
    return {
      schedule: row.schedule,
      at: row.at_time,
      weekday: row.weekday === null ? null : Number(row.weekday),
      rrule: row.rrule ?? null,
      dtstart: row.dtstart ?? null,
      timeZone: row.time_zone,
      enabled: Boolean(row.enabled),
    }
  }

  private cancelPendingAutomationRetries(automationId: string, reason: string, clockIso: string): number {
    const result = this.db
      .prepare(
        `UPDATE studio_automation_runs
         SET state = 'canceled', error = ?, ended_at = COALESCE(ended_at, ?), updated_at = ?
         WHERE automation_id = ? AND state = 'retry_scheduled'`,
      )
      .run(reason, clockIso, clockIso, automationId)
    return Number(result.changes)
  }

  private requireAutomationRunRow(runId: string): AutomationRunRow {
    const row = this.db.prepare('SELECT * FROM studio_automation_runs WHERE id = ?').get(runId) as
      | AutomationRunRow
      | undefined
    if (!row) throw notFound('定时任务运行', runId)
    return row
  }

  private findAutomationRunBySchedule(automationId: string, scheduledAt: string): AutomationRunRow | undefined {
    return this.db
      .prepare('SELECT * FROM studio_automation_runs WHERE automation_id = ? AND scheduled_at = ?')
      .get(automationId, scheduledAt) as AutomationRunRow | undefined
  }

  private canReuseConversation(prior: AutomationRunRow, automation: AutomationRow): boolean {
    if (prior.state !== 'completed' || !prior.conversation_id) return false
    const priorOwner = parseJson<TargetKey | null>(prior.owner_json, null)
    const currentOwner = parseJson<TargetKey | null>(automation.owner_json, null)
    if (!priorOwner || !currentOwner) return false
    if (
      priorOwner.kind !== currentOwner.kind ||
      priorOwner.id !== currentOwner.id ||
      Number(priorOwner.version) !== Number(currentOwner.version)
    ) {
      return false
    }
    if ((prior.space_id ?? null) !== (automation.space_id ?? null)) return false
    const currentProjects = parseJson<string[]>(automation.project_ids_json, [])
    const priorProjects = parseJson<string[]>(prior.project_ids_json, [])
    if (!sameStringSet(priorProjects, currentProjects)) return false
    const conversation = this.db
      .prepare('SELECT id, state, space_id FROM work_conversations WHERE id = ?')
      .get(prior.conversation_id) as { id: string; state: string; space_id: string | null } | undefined
    if (!conversation) return false
    if (conversation.state !== 'active') return false
    if ((conversation.space_id ?? null) !== (automation.space_id ?? null)) return false
    const members = this.db
      .prepare('SELECT project_id FROM work_conversation_members WHERE work_conversation_id = ?')
      .all(conversation.id) as Array<{ project_id: string }>
    if (!sameStringSet(members.map((member) => member.project_id), currentProjects)) return false
    if (!idleConversation(this.db, conversation.id)) return false
    return true
  }

  private appendAutomationItem(
    conversationId: string,
    automation: AutomationRow,
    input: {
      runId: string
      turnId: string | null
      scheduledAt: string
      nowIso: string
    },
  ): void {
    const seqRow = this.db
      .prepare('SELECT COALESCE(MAX(seq), 0) AS seq FROM work_conversation_items WHERE work_conversation_id = ?')
      .get(conversationId) as { seq: number | bigint } | undefined
    const seq = Number(seqRow?.seq ?? 0) + 1
    const itemId = makeId('ITM')
    this.db
      .prepare(
        `INSERT INTO work_conversation_items(
          id, work_conversation_id, seq, kind, source_type, source_id, source_key, author_ref, body,
          payload_json, item_revision, created_at, updated_at
        ) VALUES (?, ?, ?, 'system', 'automation', ?, ?, 'system', ?, ?, 0, ?, ?)`,
      )
      .run(
        itemId,
        conversationId,
        seq,
        automation.id,
        `automation:${automation.id}:${input.runId}`,
        `定时任务「${automation.name}」触发本次执行。`,
        JSON.stringify({
          automationId: automation.id,
          runId: input.runId,
          turnId: input.turnId,
          instruction: automation.instruction,
          owner: parseJson<TargetKey | null>(automation.owner_json, null),
          projectIds: parseJson<string[]>(automation.project_ids_json, []),
          spaceId: automation.space_id,
          scheduledAt: input.scheduledAt,
        }),
        input.nowIso,
        input.nowIso,
      )
  }

  private createAutomationConversation(
    automation: AutomationRow,
    input: {
      runId: string
      turnId: string | null
      scheduledAt: string
      nowIso: string
    },
  ): string {
    const conversationId = makeId('CNV')
    const projectIds = parseJson<string[]>(automation.project_ids_json, [])
    const projectRows = getProjectRows(this.db, projectIds)
    const orderedProjects = projectIds.map((projectId) =>
      projectRows.get(projectId) ?? { id: projectId, code: projectId, name: projectId },
    )
    const firstProjectId = orderedProjects[0]?.id ?? null
    const kind = orderedProjects.length > 1 ? 'team' : 'solo'
    let missionId: string | null = null
    if (orderedProjects.length > 0) {
      missionId = makeId('MSN')
      const title = `${automation.name} run`
      this.db
        .prepare(
          `INSERT INTO missions(
            id, code, name, name_en, status, intent, phase, summary, summary_en, brief, brief_en,
            owner, owner_en, updated_at, space_id, project_ids_json, dependencies_json, gates_json,
            coordinator_json, created_at
          ) VALUES (?, ?, ?, ?, 'watching', 'research', 'analyzing', ?, ?, ?, ?, 'Matrix Agent', 'Matrix Agent',
            ?, ?, ?, '[]', '[]', '', ?)`,
        )
        .run(
          missionId,
          missionId,
          title,
          title,
          `${orderedProjects[0]!.code} automation run`,
          `${orderedProjects[0]!.code} automation run`,
          automation.instruction,
          automation.instruction,
          input.nowIso,
          automation.space_id,
          JSON.stringify(projectIds),
          input.nowIso,
        )
    }
    this.db
      .prepare(
        `INSERT INTO work_conversations(
          id, code, title, title_en, space_id, primary_project_id, kind, state, revision,
          active_mission_id, created_at, updated_at, archived_at, canceled_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, 'active', 0, ?, ?, ?, NULL, NULL)`,
      )
      .run(
        conversationId,
        conversationId,
        `${automation.name} run`.slice(0, 200),
        `${automation.name} run`.slice(0, 200),
        automation.space_id,
        firstProjectId,
        kind,
        missionId,
        input.nowIso,
        input.nowIso,
      )
    this.db
      .prepare('INSERT INTO studio_conversations(cid, protocol, created_at, upgraded_at) VALUES (?, 1, ?, NULL)')
      .run(conversationId, input.nowIso)
    if (missionId) {
      this.db
        .prepare(
          `INSERT INTO mission_links(work_conversation_id, mission_id, episode, role, owner, created_at, updated_at)
           VALUES (?, ?, 1, 'primary', 'v5', ?, ?)`,
        )
        .run(conversationId, missionId, input.nowIso, input.nowIso)
    }
    for (const project of orderedProjects) {
      this.db
        .prepare(
          `INSERT INTO work_conversation_members(
            id, work_conversation_id, project_id, custom_agent_id, display_name, role_label, state, created_at, updated_at
          ) VALUES (?, ?, ?, NULL, ?, ?, 'active', ?, ?)`,
        )
        .run(makeId('MEM'), conversationId, project.id, project.name, project.code, input.nowIso, input.nowIso)
    }
    this.appendAutomationItem(conversationId, automation, {
      runId: input.runId,
      turnId: input.turnId,
      scheduledAt: input.scheduledAt,
      nowIso: input.nowIso,
    })
    return conversationId
  }

  private insertAutomationRunRow(
    automation: AutomationRow,
    input: {
      runId: string
      trigger: string
      scheduledAt: string
      state: string
      precheckResult: PrecheckResult | null
      conversationId: string | null
      turnId: string | null
      inputId: string | null
      schedulerKind: string | null
      generationId: string | null
      preview: boolean
      reused: boolean
      error: string | null
      clockIso: string
      ended: boolean
      retryAttempt?: number
      retryOfRunId?: string | null
      approvalRequired?: boolean
      sshTaskId?: string | null
      approvalDecidedAt?: string | null
      approvalReason?: string | null
      cancelRequestedAt?: string | null
    },
  ): AutomationRunRow {
    // Wall-clock execution start is separate from the simulated/scheduled
    // clock used for schedule bookkeeping so timeout_sec measures real waits.
    const startedAt = nowIso()
    this.db
      .prepare(
        `INSERT INTO studio_automation_runs(
          id, automation_id, definition_version, trigger, scheduled_at, state, precheck_result_json,
          conversation_id, turn_id, input_id, scheduler_kind, scheduler_generation_id, preview, reused,
          retry_attempt, retry_of_run_id, error, owner_json, project_ids_json, space_id, started_at,
          ended_at, ssh_task_id, cancel_requested_at, approval_required, approval_decided_at,
          approval_reason, created_at, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        input.runId,
        automation.id,
        Number(automation.version),
        input.trigger,
        input.scheduledAt,
        input.state,
        input.precheckResult === null ? null : JSON.stringify(input.precheckResult),
        input.conversationId,
        input.turnId,
        input.inputId,
        input.schedulerKind,
        input.generationId,
        input.preview ? 1 : 0,
        input.reused ? 1 : 0,
        input.retryAttempt ?? 0,
        input.retryOfRunId ?? null,
        input.error,
        automation.owner_json,
        automation.project_ids_json,
        automation.space_id,
        startedAt,
        input.ended ? startedAt : null,
        input.sshTaskId ?? null,
        input.cancelRequestedAt ?? null,
        input.approvalRequired ? 1 : 0,
        input.approvalDecidedAt ?? null,
        input.approvalReason ?? null,
        input.clockIso,
        input.clockIso,
      )
    return this.requireAutomationRunRow(input.runId)
  }

  private updateAutomationAfterFormal(
    automation: AutomationRow,
    opts: { clock: Date; clockIso: string; scheduledAt: string; updateNextRunAt: boolean },
  ): void {
    if (opts.updateNextRunAt) {
      const fromDate = new Date(
        Math.max(opts.clock.getTime(), Date.parse(opts.scheduledAt) || opts.clock.getTime()),
      )
      const next = computeNextRunAt(this.automationDefFromRow(automation), fromDate)
      this.db
        .prepare(
          `UPDATE studio_automations
           SET last_run_at = ?, next_run_at = ?, updated_at = ?
           WHERE id = ?`,
        )
        .run(opts.clockIso, next, opts.clockIso, automation.id)
    } else {
      this.db
        .prepare('UPDATE studio_automations SET last_run_at = ?, updated_at = ? WHERE id = ?')
        .run(opts.clockIso, opts.clockIso, automation.id)
    }
  }

  private updateAutomationRunExecution(
    runId: string,
    input: {
      state: string
      precheckResult: PrecheckResult | null
      conversationId: string | null
      turnId: string | null
      inputId: string | null
      schedulerKind: string | null
      generationId: string | null
      reused: boolean
      error: string | null
      clockIso: string
      ended: boolean
    },
  ): AutomationRunRow {
    this.db
      .prepare(
        `UPDATE studio_automation_runs
         SET state = ?, precheck_result_json = ?, conversation_id = ?, turn_id = ?,
             input_id = ?, scheduler_kind = ?, scheduler_generation_id = ?, reused = ?,
             error = ?, ended_at = ?, updated_at = ?
         WHERE id = ?`,
      )
      .run(
        input.state,
        input.precheckResult === null ? null : JSON.stringify(input.precheckResult),
        input.conversationId,
        input.turnId,
        input.inputId,
        input.schedulerKind,
        input.generationId,
        input.reused ? 1 : 0,
        input.error,
        input.ended ? input.clockIso : null,
        input.clockIso,
        runId,
      )
    return this.requireAutomationRunRow(runId)
  }

  private async withAutomationRunLock<T>(runId: string, fn: () => Promise<T>): Promise<T> {
    const previous = this.automationRunLocks.get(runId) ?? Promise.resolve()
    let release!: () => void
    const current = new Promise<void>((resolve) => {
      release = resolve
    })
    this.automationRunLocks.set(runId, current)
    await previous.catch(() => undefined)
    try {
      return await fn()
    } finally {
      release()
      if (this.automationRunLocks.get(runId) === current) this.automationRunLocks.delete(runId)
    }
  }

  private updateAutomationRunSsh(
    runId: string,
    input: {
      state: string
      error: string | null
      precheckResult?: PrecheckResult | null
      schedulerKind?: string | null
      sshTaskId?: string | null
      approvalRequired?: boolean
      approvalDecidedAt?: string | null
      approvalReason?: string | null
      cancelRequestedAt?: string | null
      clockIso: string
      ended: boolean
      clearApproval?: boolean
    },
  ): AutomationRunRow {
    this.db
      .prepare(
        `UPDATE studio_automation_runs
         SET state = ?, error = ?,
             precheck_result_json = COALESCE(?, precheck_result_json),
             scheduler_kind = COALESCE(?, scheduler_kind),
             ssh_task_id = COALESCE(?, ssh_task_id),
             approval_required = COALESCE(?, approval_required),
             approval_decided_at = CASE WHEN ? = 1 THEN NULL ELSE COALESCE(?, approval_decided_at) END,
             approval_reason = CASE WHEN ? = 1 THEN NULL ELSE COALESCE(?, approval_reason) END,
             cancel_requested_at = COALESCE(?, cancel_requested_at),
             ended_at = ?, updated_at = ?
         WHERE id = ?`,
      )
      .run(
        input.state,
        input.error,
        input.precheckResult === undefined
          ? null
          : input.precheckResult === null
            ? null
            : JSON.stringify(input.precheckResult),
        input.schedulerKind ?? null,
        input.sshTaskId ?? null,
        input.approvalRequired === undefined ? null : input.approvalRequired ? 1 : 0,
        input.clearApproval ? 1 : 0,
        input.approvalDecidedAt ?? null,
        input.clearApproval ? 1 : 0,
        input.approvalReason ?? null,
        input.cancelRequestedAt ?? null,
        input.ended ? input.clockIso : null,
        input.clockIso,
        runId,
      )
    return this.requireAutomationRunRow(runId)
  }

  private sshTaskSummary(taskId: string | null): WorkflowSshTaskSnapshot | null {
    if (!taskId) return null
    if (this.sshRuntime) {
      try {
        return this.sshRuntime.getTask(taskId, 0)
      } catch {
        // Fall through to the persisted studio_ssh_tasks row.
      }
    }
    try {
      const row = this.db.prepare('SELECT * FROM studio_ssh_tasks WHERE id = ?').get(taskId) as
        | {
            id: string
            state: string
            exit_code: number | null
            signal: string | null
            reason: string | null
            timed_out: number
            output: string
            seq: number
            truncated: number
          }
        | undefined
      if (!row) return null
      return {
        taskId: row.id,
        state: row.state,
        exitCode: row.exit_code,
        signal: row.signal,
        reason: row.reason,
        timedOut: Boolean(row.timed_out),
        output: row.output,
        truncated: Boolean(row.truncated),
        seq: Number(row.seq) || 0,
      }
    } catch {
      return null
    }
  }

  private mapRunDetail(row: AutomationRunRow): AutomationRunDetail {
    return mapAutomationRunRow(row, this.sshTaskSummary(row.ssh_task_id))
  }

  private reserveAutomationRun(
    automation: AutomationRow,
    input: { runId: string; trigger: string; scheduledAt: string; clockIso: string },
  ): AutomationRunRow {
    return this.insertAutomationRunRow(automation, {
      runId: input.runId,
      trigger: input.trigger,
      scheduledAt: input.scheduledAt,
      state: 'dispatching',
      precheckResult: null,
      conversationId: null,
      turnId: null,
      inputId: null,
      schedulerKind: null,
      generationId: null,
      preview: false,
      reused: false,
      error: null,
      clockIso: input.clockIso,
      ended: false,
    })
  }

  private recordAutomationFailureAndRetry(
    failedRun: AutomationRunRow,
    baseClockIso: string,
  ): { retryScheduled: boolean; retryRunId?: string; retryScheduledAt?: string; reason?: string } {
    const automation = this.db
      .prepare('SELECT * FROM studio_automations WHERE id = ?')
      .get(failedRun.automation_id) as AutomationRow | undefined
    const retry = this.scheduleAutomationRetry(automation, failedRun, baseClockIso)
    this.events.emit(
      'studio.automation.failed',
      {
        automationId: failedRun.automation_id,
        automationName: automation?.name ?? null,
        runId: failedRun.id,
        state: failedRun.state,
        error: failedRun.error,
        trigger: failedRun.trigger,
        retryAttempt: Number(failedRun.retry_attempt ?? 0),
        retryMax: automation ? Number(automation.retry_max ?? 0) : 0,
        retryBackoffSec: automation ? Number(automation.retry_backoff_sec ?? 60) : 60,
        retryScheduled: retry.retryScheduled,
        ...(retry.retryRunId ? { retryRunId: retry.retryRunId } : {}),
        ...(retry.retryScheduledAt ? { retryScheduledAt: retry.retryScheduledAt } : {}),
        ...(retry.reason ? { retryReason: retry.reason } : {}),
      },
      {
        runId: failedRun.id,
        ...(failedRun.conversation_id ? { conversationId: failedRun.conversation_id } : {}),
      },
    )
    return retry
  }

  private scheduleAutomationRetry(
    automation: AutomationRow | undefined,
    failedRun: AutomationRunRow,
    baseClockIso: string,
  ): { retryScheduled: boolean; retryRunId?: string; retryScheduledAt?: string; reason?: string } {
    if (!automation) return { retryScheduled: false, reason: 'automation_missing' }
    if (failedRun.preview) return { retryScheduled: false, reason: 'preview' }
    if (failedRun.state !== 'failed' && failedRun.state !== 'precheck_failed') {
      return { retryScheduled: false, reason: 'not_retryable_state' }
    }
    const fresh = this.db
      .prepare('SELECT * FROM studio_automations WHERE id = ?')
      .get(automation.id) as AutomationRow | undefined
    if (!fresh) return { retryScheduled: false, reason: 'automation_missing' }
    if (!Boolean(fresh.enabled)) return { retryScheduled: false, reason: 'automation_disabled' }
    const retryMax = Number(fresh.retry_max ?? 0)
    if (!Number.isInteger(retryMax) || retryMax <= 0) {
      return { retryScheduled: false, reason: 'retry_disabled' }
    }
    const attempt = Number(failedRun.retry_attempt ?? 0)
    if (attempt >= retryMax) return { retryScheduled: false, reason: 'retry_exhausted' }
    const existing = this.db
      .prepare('SELECT * FROM studio_automation_runs WHERE retry_of_run_id = ?')
      .get(failedRun.id) as AutomationRunRow | undefined
    if (existing) {
      return {
        retryScheduled: existing.state === 'retry_scheduled',
        retryRunId: existing.id,
        retryScheduledAt: existing.scheduled_at,
        ...(existing.state === 'canceled' ? { reason: 'retry_canceled' } : {}),
      }
    }
    const rawBackoff = Number(fresh.retry_backoff_sec ?? 60)
    const backoffSec = Number.isFinite(rawBackoff)
      ? Math.min(3600, Math.max(1, Math.trunc(rawBackoff)))
      : 60
    const anchorMs = Date.parse(baseClockIso)
    let retryAtMs = (Number.isFinite(anchorMs) ? anchorMs : Date.now()) + backoffSec * 1000
    try {
      return this.db.transaction(() => {
        const current = this.db
          .prepare('SELECT * FROM studio_automations WHERE id = ?')
          .get(fresh.id) as AutomationRow | undefined
        if (!current || !Boolean(current.enabled)) {
          return { retryScheduled: false, reason: 'automation_disabled' }
        }
        const currentMax = Number(current.retry_max ?? 0)
        if (!Number.isInteger(currentMax) || currentMax <= 0 || attempt >= currentMax) {
          return {
            retryScheduled: false,
            reason: currentMax <= 0 ? 'retry_disabled' : 'retry_exhausted',
          }
        }
        const raced = this.db
          .prepare('SELECT * FROM studio_automation_runs WHERE retry_of_run_id = ?')
          .get(failedRun.id) as AutomationRunRow | undefined
        if (raced) {
          return {
            retryScheduled: raced.state === 'retry_scheduled',
            retryRunId: raced.id,
            retryScheduledAt: raced.scheduled_at,
          }
        }
        let scheduledAt = new Date(retryAtMs).toISOString()
        let guard = 0
        while (this.findAutomationRunBySchedule(current.id, scheduledAt) && guard < 120) {
          retryAtMs += 1000
          scheduledAt = new Date(retryAtMs).toISOString()
          guard += 1
        }
        if (this.findAutomationRunBySchedule(current.id, scheduledAt)) {
          return { retryScheduled: false, reason: 'schedule_conflict' }
        }
        const retryRunId = makeId('AR')
        this.insertAutomationRunRow(current, {
          runId: retryRunId,
          trigger: 'retry',
          scheduledAt,
          state: 'retry_scheduled',
          precheckResult: null,
          conversationId: null,
          turnId: null,
          inputId: null,
          schedulerKind: null,
          generationId: null,
          preview: false,
          reused: false,
          error: null,
          clockIso: baseClockIso,
          ended: false,
          retryAttempt: attempt + 1,
          retryOfRunId: failedRun.id,
        })
        return {
          retryScheduled: true,
          retryRunId,
          retryScheduledAt: scheduledAt,
        }
      })
    } catch (caught) {
      if (isUniqueConstraintError(caught)) {
        const existingAfter = this.db
          .prepare('SELECT * FROM studio_automation_runs WHERE retry_of_run_id = ?')
          .get(failedRun.id) as AutomationRunRow | undefined
        if (existingAfter) {
          return {
            retryScheduled: existingAfter.state === 'retry_scheduled',
            retryRunId: existingAfter.id,
            retryScheduledAt: existingAfter.scheduled_at,
          }
        }
      }
      return { retryScheduled: false, reason: `schedule_failed: ${errorMessage(caught)}` }
    }
  }

  private resolvePrecheckCwd(automation: AutomationRow): { cwd: string | null; error: string | null } {
    const projectIds = parseJson<string[]>(automation.project_ids_json, [])
    const firstProjectId = projectIds[0]
    if (!firstProjectId) {
      return {
        cwd: null,
        error: '预检需要至少一个关联项目作为工作目录；该定时任务未配置项目，未执行预检命令。',
      }
    }
    const project = this.db
      .prepare('SELECT id, code, name, path FROM projects WHERE id = ?')
      .get(firstProjectId) as { id: string; code: string; name: string; path: string } | undefined
    if (!project) {
      return {
        cwd: null,
        error: `预检无法定位首个关联项目 ${firstProjectId}，未执行预检命令。`,
      }
    }
    const rawPath = typeof project.path === 'string' ? project.path.trim() : ''
    if (!rawPath) {
      return {
        cwd: null,
        error: `项目 ${project.code || firstProjectId} 未配置本地路径，无法执行预检命令。`,
      }
    }
    try {
      const resolved = fs.realpathSync.native(path.resolve(rawPath))
      if (!fs.statSync(resolved).isDirectory()) {
        return {
          cwd: null,
          error: `项目 ${project.code || firstProjectId} 的本地路径不是目录，无法执行预检命令。`,
        }
      }
      return { cwd: resolved, error: null }
    } catch {
      return {
        cwd: null,
        error: `项目 ${project.code || firstProjectId} 的本地路径不存在或不可用，无法执行预检命令。`,
      }
    }
  }

  private resolvePrecheckTimeoutSec(automation: AutomationRow, precheck: PrecheckConfig | null): number {
    const raw = Number(precheck?.timeout ?? automation.timeout_sec ?? 60)
    if (!Number.isFinite(raw)) return 60
    return Math.min(PRECHECK_MAX_TIMEOUT_SEC, Math.max(PRECHECK_MIN_TIMEOUT_SEC, Math.trunc(raw)))
  }

  private async runAutomationPrecheck(
    automation: AutomationRow,
    command: string,
    precheck: PrecheckConfig | null,
  ): Promise<{ result: PrecheckResult; timeoutSec: number }> {
    const timeoutSec = this.resolvePrecheckTimeoutSec(automation, precheck)
    const startedAt = Date.now()
    const cwdResolution = this.resolvePrecheckCwd(automation)
    if (!cwdResolution.cwd) {
      return {
        timeoutSec,
        result: {
          exitCode: null,
          timedOut: false,
          durationMs: Math.max(0, Date.now() - startedAt),
          command,
          cwd: null,
          stdout: '',
          stderr: '',
          outputTruncated: false,
          signal: null,
          error: cwdResolution.error,
        },
      }
    }
    const outcome = await runPrecheckProcess({
      command,
      cwd: cwdResolution.cwd,
      timeoutMs: timeoutSec * 1000,
    })
    return {
      timeoutSec,
      result: {
        exitCode: outcome.exitCode,
        timedOut: outcome.timedOut,
        durationMs: outcome.durationMs,
        command,
        cwd: cwdResolution.cwd,
        stdout: outcome.stdout,
        stderr: outcome.stderr,
        outputTruncated: outcome.outputTruncated,
        signal: outcome.signal,
        error: outcome.error,
      },
    }
  }

  private precheckFailureMessage(result: PrecheckResult, timeoutSec: number): string {
    if (result.timedOut) {
      return `预检失败：命令在 ${timeoutSec} 秒内未完成，已终止进程树；本次正式运行未启动。`
    }
    if (result.error) {
      return `预检失败：${result.error}；本次正式运行未启动。`
    }
    if (result.exitCode !== null) {
      return `预检失败：命令退出码 ${result.exitCode}；本次正式运行未启动。`
    }
    if (result.signal) {
      return `预检失败：命令被信号 ${result.signal} 终止；本次正式运行未启动。`
    }
    return '预检失败：命令未返回有效退出码；本次正式运行未启动。'
  }

  private async executeAutomation(
    automation: AutomationRow,
    opts: {
      runId: string
      trigger: string
      scheduledAt: string
      dryRun: boolean
      previousRow?: AutomationRunRow
      clock: Date
      clockIso: string
      updateNextRunAt: boolean
      reserved?: boolean
      updateTimestamps?: boolean
    },
  ): Promise<{ run: AutomationRunDetail; created: boolean }> {
    const reserved = opts.reserved === true
    const updateTimestamps = opts.updateTimestamps !== false
    if (opts.dryRun) {
      if (reserved) throw new Error('Preview runs cannot reuse a formal reservation.')
      const row = this.insertAutomationRunRow(automation, {
        runId: opts.runId,
        trigger: opts.trigger,
        scheduledAt: opts.scheduledAt,
        state: 'previewed',
        precheckResult: null,
        conversationId: null,
        turnId: null,
        inputId: null,
        schedulerKind: null,
        generationId: null,
        preview: true,
        reused: false,
        error: null,
        clockIso: opts.clockIso,
        ended: true,
      })
      return { run: this.mapRunDetail(row), created: true }
    }

    const precheck = parseJson<PrecheckConfig | null>(automation.precheck_json, null)
    const precheckCommand =
      precheck && typeof precheck.command === 'string' && precheck.command.trim().length > 0
        ? precheck.command.trim()
        : null
    let precheckResult: PrecheckResult | null = null
    if (precheckCommand) {
      if (reserved) this.activePrechecks.add(opts.runId)
      let outcome: { result: PrecheckResult; timeoutSec: number }
      try {
        outcome = await this.runAutomationPrecheck(automation, precheckCommand, precheck)
      } finally {
        if (reserved) this.activePrechecks.delete(opts.runId)
      }
      precheckResult = outcome.result
      const passed =
        precheckResult.exitCode === 0 && !precheckResult.timedOut && !precheckResult.error
      if (!passed) {
        if (reserved) {
          const cancelledRun = this.requireAutomationRunRow(opts.runId)
          if (cancelledRun.state === 'canceled' || cancelledRun.cancel_requested_at) {
            return { run: this.mapRunDetail(cancelledRun), created: true }
          }
        }
        const fields = {
          state: 'precheck_failed',
          precheckResult,
          conversationId: null,
          turnId: null,
          inputId: null,
          schedulerKind: null,
          generationId: null,
          reused: false,
          error: this.precheckFailureMessage(precheckResult, outcome.timeoutSec),
          clockIso: opts.clockIso,
          ended: true,
        }
        const row = reserved
          ? this.updateAutomationRunExecution(opts.runId, fields)
          : this.insertAutomationRunRow(automation, {
              runId: opts.runId,
              trigger: opts.trigger,
              scheduledAt: opts.scheduledAt,
              preview: false,
              ...fields,
            })
        if (updateTimestamps) this.updateAutomationAfterFormal(automation, opts)
        if (row.state === 'precheck_failed') {
          this.recordAutomationFailureAndRetry(row, opts.clockIso)
        }
        return { run: this.mapRunDetail(row), created: true }
      }
    }

    if (reserved) {
      const freshRun = this.requireAutomationRunRow(opts.runId)
      if (freshRun.state === 'canceled' || freshRun.cancel_requested_at) {
        return { run: this.mapRunDetail(freshRun), created: true }
      }
    }
    const sshConfig = parseAutomationSsh(automation.ssh_json)
    if (sshConfig) {
      const sshRow = await this.executeSshAutomation(automation, sshConfig, opts, precheckResult)
      return { run: this.mapRunDetail(sshRow), created: true }
    }

    let state = 'queued'
    let error: string | null = null
    let conversationId: string | null = null
    let turnId: string | null = null
    let inputId: string | null = null
    let schedulerKind: string | null = null
    let generationId: string | null = null
    let reused = false

    try {
      const { studio } = this.requireScheduler()
      const owner = parseJson<TargetKey>(automation.owner_json, { kind: 'bot', id: '', version: 0 })
      const target = requireTargetRow(this.db, owner, '定时任务执行对象')
      const routes = targetRoutes(target)
      const projectIds = parseJson<string[]>(automation.project_ids_json, [])
      const preferTask =
        (owner.kind === 'agent' || owner.kind === 'engine') && routes.includes('task')
      const route: 'task' | 'reply' | null = preferTask
        ? 'task'
        : routes.includes('reply')
          ? 'reply'
          : null
      if (!route) {
        throw new ApiError(
          422,
          'ROUTE_UNSUPPORTED',
          `执行对象 ${target.name} 不支持受控调度器可执行的 reply/task 路线，本次正式运行未启动。`,
          `Executor ${target.name} supports neither reply nor task routes for the controlled scheduler.`,
          { target: owner },
        )
      }
      if (route === 'reply' && replyTargetIsFixture(this.db, target)) {
        throw new ApiError(
          422,
          'CAPABILITY_UNSUPPORTED',
          FIXTURE_REPLY_UNSUPPORTED,
          'Select a configured model or a task-capable agent or engine for this automation.',
          { target: owner },
        )
      }
      if (route === 'task' && projectIds.length !== 1) {
        throw new ApiError(
          422,
          'TARGET_SCOPE_MISMATCH',
          `受控任务路线的 Agent/Engine 执行对象一次只支持一个项目（当前 ${projectIds.length} 个）；本次正式运行未启动。`,
          `Agent/engine task runs support exactly one project (received ${projectIds.length}).`,
          { projectIds },
        )
      }
      let prior = opts.previousRow
      if (prior === undefined && Boolean(automation.reuse)) {
        prior = this.db
          .prepare(
            `SELECT * FROM studio_automation_runs
             WHERE automation_id = ? AND state = 'completed' AND conversation_id IS NOT NULL
             ORDER BY created_at DESC, rowid DESC LIMIT 1`,
          )
          .get(automation.id) as AutomationRunRow | undefined
      }
      if (prior && Boolean(automation.reuse) && this.canReuseConversation(prior, automation)) {
        conversationId = prior.conversation_id!
        reused = true
        this.appendAutomationItem(conversationId, automation, {
          runId: opts.runId,
          turnId: null,
          scheduledAt: opts.scheduledAt,
          nowIso: opts.clockIso,
        })
        this.db
          .prepare('UPDATE work_conversations SET updated_at = ? WHERE id = ?')
          .run(opts.clockIso, conversationId)
      } else {
        conversationId = this.createAutomationConversation(automation, {
          runId: opts.runId,
          turnId: null,
          scheduledAt: opts.scheduledAt,
          nowIso: opts.clockIso,
        })
        reused = false
      }
      if (isStudioSessionPermissionMode(automation.session_permission)) {
        setStudioSessionPermission(this.db, conversationId, automation.session_permission)
      }
      const conversation = this.db
        .prepare('SELECT revision FROM work_conversations WHERE id = ?')
        .get(conversationId) as { revision: number }
      const selectedTarget: StudioSelectedTarget = {
        kind: owner.kind,
        id: owner.id,
        version: owner.version,
      }
      const input: StudioInput =
        route === 'task'
          ? {
              clientId: makeId('AU-IN'),
              body: automation.instruction,
              target: selectedTarget,
              route: 'task',
              intent: 'inspect',
              projectIds,
            }
          : {
              clientId: makeId('AU-IN'),
              body: automation.instruction,
              target: selectedTarget,
              route: 'reply',
              intent: 'ask',
              projectIds: [],
            }
      const result = await studio.submitInput(conversationId, {
        expectedConversationRevision: Number(conversation.revision),
        input,
      })
      const receipt = result.receipt
      turnId = receipt.turnId
      schedulerKind = receipt.route
      if (receipt.route === 'task') {
        inputId = receipt.inputId
      } else {
        generationId = receipt.generationId
      }
      state = 'queued'
    } catch (caught) {
      state = 'failed'
      error = caught instanceof Error ? caught.message : String(caught)
      turnId = null
      inputId = null
      schedulerKind = null
      generationId = null
    }

    const fields = {
      state,
      precheckResult,
      conversationId,
      turnId,
      inputId,
      schedulerKind,
      generationId,
      reused,
      error,
      clockIso: opts.clockIso,
      ended: state === 'failed',
    }
    const row = reserved
      ? this.updateAutomationRunExecution(opts.runId, fields)
      : this.insertAutomationRunRow(automation, {
          runId: opts.runId,
          trigger: opts.trigger,
          scheduledAt: opts.scheduledAt,
          preview: false,
          ...fields,
        })
    if (updateTimestamps) this.updateAutomationAfterFormal(automation, opts)
    if (row.state === 'failed') {
      this.recordAutomationFailureAndRetry(row, opts.clockIso)
    }
    return { run: this.mapRunDetail(row), created: true }
  }

  private truncateRunError(message: string, maxChars = 1000): string {
    const cleaned = message.replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]+/g, ' ').trim()
    return cleaned.length > maxChars ? `${cleaned.slice(0, maxChars)}…` : cleaned
  }

  private sshTaskOutcome(task: WorkflowSshTaskSnapshot): { state: string; error: string | null } {
    const state = typeof task.state === 'string' ? task.state : ''
    if (state === 'completed') {
      const exitCode = task.exitCode ?? 0
      return exitCode === 0
        ? { state: 'completed', error: null }
        : { state: 'failed', error: `远程 SSH 任务失败（退出码 ${exitCode}）。` }
    }
    if (state === 'starting' || state === 'running') return { state: 'running', error: null }
    if (state === 'canceled') return { state: 'canceled', error: task.reason || '远程 SSH 任务已取消。' }
    if (state === 'closed') return { state: 'failed', error: task.reason || '远程 SSH 任务已关闭，未确认成功。' }
    if (state === 'lost') return { state: 'unknown', error: task.reason || '远程 SSH 任务状态未知，需要人工核对。' }
    if (state === 'failed') {
      const detail = task.timedOut
        ? task.reason || '远程 SSH 任务执行超时。'
        : task.reason || `退出码 ${task.exitCode ?? 'unknown'}`
      return { state: 'failed', error: `远程 SSH 任务失败：${detail}` }
    }
    return { state: 'failed', error: `远程 SSH 任务状态 ${state || 'unknown'} 未完成。` }
  }

  private countActiveSshRuns(projectId: string, excludeRunId: string): number {
    const rows = this.db
      .prepare(
        `SELECT r.id, r.state, a.ssh_json
         FROM studio_automation_runs r
         JOIN studio_automations a ON a.id = r.automation_id
         WHERE r.id != ? AND r.scheduler_kind = 'ssh' AND r.cancel_requested_at IS NULL
           AND (r.state = 'running' OR r.state = 'dispatching')`,
      )
      .all(excludeRunId) as Array<{ id: string; state: string; ssh_json: string | null }>
    let active = 0
    for (const row of rows) {
      const ssh = parseAutomationSsh(row.ssh_json)
      if (ssh && ssh.projectId === projectId) active += 1
    }
    return active
  }

  private async dispatchSshAutomationRun(
    automation: AutomationRow,
    ssh: AutomationSshConfig,
    runId: string,
    opts: {
      trigger: string
      scheduledAt: string
      clock: Date
      clockIso: string
      updateNextRunAt: boolean
      updateTimestamps: boolean
      precheckResult: PrecheckResult | null
    },
  ): Promise<AutomationRunRow> {
    const fresh = this.requireAutomationRunRow(runId)
    if (fresh.state === 'canceled' || fresh.cancel_requested_at) return fresh
    const fail = (message: string): AutomationRunRow => {
      const failed = this.updateAutomationRunSsh(runId, {
        state: 'failed',
        error: this.truncateRunError(message),
        precheckResult: opts.precheckResult,
        schedulerKind: 'ssh',
        clockIso: opts.clockIso,
        ended: true,
        clearApproval: true,
      })
      if (opts.updateTimestamps) this.updateAutomationAfterFormal(automation, opts)
      this.recordAutomationFailureAndRetry(failed, opts.clockIso)
      return failed
    }
    if (!this.sshRuntime) return fail('SSH 运行时当前不可用，远程任务未启动。')
    const active = this.countActiveSshRuns(ssh.projectId, runId)
    if (active >= ssh.maxConcurrent) {
      const queued = this.updateAutomationRunSsh(runId, {
        state: 'queued',
        error: null,
        precheckResult: opts.precheckResult,
        schedulerKind: 'ssh',
        clockIso: opts.clockIso,
        ended: false,
      })
      if (opts.updateTimestamps) this.updateAutomationAfterFormal(automation, opts)
      return queued
    }
    this.updateAutomationRunSsh(runId, {
      state: 'dispatching',
      error: null,
      precheckResult: opts.precheckResult,
      schedulerKind: 'ssh',
      clockIso: opts.clockIso,
      ended: false,
    })
    let task: WorkflowSshTaskSnapshot
    try {
      const timeoutMs = Math.min(600_000, Math.max(100, Number(automation.timeout_sec || 60) * 1000))
      task = await this.sshRuntime.createTask(ssh.projectId, {
        engine: ssh.engine,
        prompt: automation.instruction,
        worktreeId: ssh.worktreeId,
        remotePath: ssh.remotePath,
        timeoutMs,
        startedBy: `automation:${automation.id}`,
      })
    } catch (error) {
      return fail(`启动远程 SSH 任务失败：${errorMessage(error)}`)
    }
    const afterCreate = this.requireAutomationRunRow(runId)
    if (afterCreate.cancel_requested_at || afterCreate.state === 'canceled') {
      try {
        await this.sshRuntime.cancelTask(task.taskId)
      } catch {
        // The task may already have finished while cancellation raced createTask.
      }
      return this.updateAutomationRunSsh(runId, {
        state: 'canceled',
        error: afterCreate.error || '用户已取消本次运行（远程任务已立即取消）。',
        precheckResult: opts.precheckResult,
        schedulerKind: 'ssh',
        sshTaskId: task.taskId,
        clockIso: opts.clockIso,
        ended: true,
      })
    }
    const outcome = this.sshTaskOutcome(task)
    const terminal = ['completed', 'failed', 'canceled', 'unknown'].includes(outcome.state)
    const row = this.updateAutomationRunSsh(runId, {
      state: outcome.state,
      error: outcome.error === null ? null : this.truncateRunError(outcome.error),
      precheckResult: opts.precheckResult,
      schedulerKind: 'ssh',
      sshTaskId: task.taskId,
      clockIso: opts.clockIso,
      ended: terminal,
    })
    if (opts.updateTimestamps) this.updateAutomationAfterFormal(automation, opts)
    if (outcome.state === 'failed') this.recordAutomationFailureAndRetry(row, opts.clockIso)
    return row
  }

  private async executeSshAutomation(
    automation: AutomationRow,
    ssh: AutomationSshConfig,
    opts: {
      runId: string
      trigger: string
      scheduledAt: string
      clock: Date
      clockIso: string
      updateNextRunAt: boolean
      updateTimestamps?: boolean
      reserved?: boolean
    },
    precheckResult: PrecheckResult | null,
  ): Promise<AutomationRunRow> {
    const fresh = opts.reserved ? this.requireAutomationRunRow(opts.runId) : null
    if (fresh && (fresh.state === 'canceled' || fresh.cancel_requested_at)) return fresh
    if (ssh.approval && opts.trigger !== 'manual') {
      const row = this.updateAutomationRunSsh(opts.runId, {
        state: 'awaiting_approval',
        error: null,
        precheckResult,
        schedulerKind: 'ssh',
        approvalRequired: true,
        clockIso: opts.clockIso,
        ended: false,
        clearApproval: true,
      })
      if (opts.updateTimestamps !== false) this.updateAutomationAfterFormal(automation, opts)
      return row
    }
    return this.withAutomationRunLock(opts.runId, () =>
      this.dispatchSshAutomationRun(automation, ssh, opts.runId, {
        trigger: opts.trigger,
        scheduledAt: opts.scheduledAt,
        clock: opts.clock,
        clockIso: opts.clockIso,
        updateNextRunAt: opts.updateNextRunAt,
        updateTimestamps: opts.updateTimestamps !== false,
        precheckResult,
      }),
    )
  }

  private async stopTimedOutAutomationRunWork(
    row: AutomationRunRow,
    reason: string,
  ): Promise<string | null> {
    const notes: string[] = []
    if (row.scheduler_kind === 'reply' && row.scheduler_generation_id) {
      const generation = this.db
        .prepare('SELECT state FROM studio_generations WHERE id = ?')
        .get(row.scheduler_generation_id) as { state: string } | undefined
      if (!generation) {
        notes.push('未找到回复生成记录，无需停止。')
      } else if (['queued', 'streaming', 'stopping'].includes(generation.state)) {
        if (!this.studio) {
          notes.push('回复生成服务当前不可用，未能停止回复生成。')
        } else if (!row.conversation_id) {
          notes.push('缺少会话关联，未能停止回复生成。')
        } else {
          try {
            const stopped = this.studio.stopGeneration(
              row.conversation_id,
              row.scheduler_generation_id,
              { reason },
            )
            if (stopped.alreadyTerminal) notes.push('回复生成已结束。')
            else if (generation.state === 'queued') notes.push('已停止排队中的回复生成。')
            else notes.push('已请求停止回复生成。')
          } catch (caught) {
            notes.push(`停止回复生成失败：${errorMessage(caught)}`)
          }
        }
      } else {
        notes.push(`回复生成状态为 ${generation.state}，未再发送停止信号。`)
      }
    } else if (row.scheduler_kind === 'task' && row.input_id) {
      const input = this.db
        .prepare(
          `SELECT id, work_conversation_id, state, delivery_stage, revision, delivered_attempt_id
           FROM user_input_queue WHERE id = ?`,
        )
        .get(row.input_id) as
        | {
            id: string
            work_conversation_id: string
            state: string
            delivery_stage: string
            revision: number | bigint
            delivered_attempt_id: string | null
          }
        | undefined
      if (!input) {
        notes.push('未找到任务输入记录，无法撤回。')
      } else {
        let withdrewQueued = false
        if (
          (input.state === 'accepted' || input.state === 'queued') &&
          input.delivery_stage === 'idle'
        ) {
          if (!this.conversations) {
            notes.push('会话服务当前不可用，未能撤回排队中的任务输入。')
          } else {
            try {
              this.conversations.deleteInput(input.id, { revision: Number(input.revision) })
              withdrewQueued = true
              notes.push('已撤回排队中的任务输入。')
            } catch (caught) {
              notes.push(`撤回排队任务输入失败：${errorMessage(caught)}`)
            }
          }
        }
        const conversationId = input.work_conversation_id || row.conversation_id
        if (conversationId) {
          const pending = this.db
            .prepare(
              `SELECT id FROM run_attempts
               WHERE work_conversation_id = ? AND outcome = 'pending'
               ORDER BY started_at ASC, rowid ASC`,
            )
            .all(conversationId) as Array<{ id: string }>
          if (pending.length > 0) {
            if (!this.conversations) {
              notes.push('会话服务当前不可用，未能停止在途执行尝试。')
            } else {
              try {
                const conversation = this.db
                  .prepare('SELECT revision FROM work_conversations WHERE id = ?')
                  .get(conversationId) as { revision: number | bigint } | undefined
                if (!conversation) {
                  notes.push('会话记录不存在，未能停止在途执行尝试。')
                } else {
                  await this.conversations.performAction(conversationId, {
                    action: 'stop_current_run',
                    attemptIds: pending.map((item) => item.id),
                    expectedConversationRevision: Number(conversation.revision),
                    reason,
                  })
                  notes.push(`已请求停止 ${pending.length} 个在途执行尝试。`)
                }
              } catch (caught) {
                notes.push(`停止在途执行尝试失败：${errorMessage(caught)}`)
              }
            }
          } else if (
            !withdrewQueued &&
            ['accepted', 'queued', 'delivered'].includes(input.state)
          ) {
            notes.push(`任务输入状态为 ${input.state}，没有可停止的在途执行尝试。`)
          }
        }
      }
    } else if (row.scheduler_kind === 'ssh' && row.ssh_task_id) {
      if (!this.sshRuntime) {
        notes.push('SSH 运行时当前不可用，未能取消远程任务。')
      } else {
        try {
          const task = await this.sshRuntime.cancelTask(row.ssh_task_id)
          notes.push(`已请求取消远程 SSH 任务 ${row.ssh_task_id}（当前状态：${task.state}）。`)
        } catch (caught) {
          notes.push(`取消远程 SSH 任务失败：${errorMessage(caught)}`)
        }
      }
    } else if (row.scheduler_kind === 'ssh') {
      notes.push('远程任务尚未启动，已阻止派发。')
    } else {
      notes.push('缺少可停止的调度关联标识，底层执行结果需人工核对。')
    }
    return notes.length > 0 ? notes.join('；') : null
  }

  private async syncAutomationRunRow(row: AutomationRunRow): Promise<AutomationRunRow> {
    const previous = this.automationRunLocks.get(row.id) ?? Promise.resolve()
    let release!: () => void
    const current = new Promise<void>((resolve) => {
      release = resolve
    })
    this.automationRunLocks.set(row.id, current)
    await previous.catch(() => undefined)
    try {
      const fresh = this.db
        .prepare('SELECT * FROM studio_automation_runs WHERE id = ?')
        .get(row.id) as AutomationRunRow | undefined
      return await this.syncAutomationRunRowLocked(fresh ?? row)
    } finally {
      release()
      if (this.automationRunLocks.get(row.id) === current) this.automationRunLocks.delete(row.id)
    }
  }

  private async syncAutomationRunRowLocked(row: AutomationRunRow): Promise<AutomationRunRow> {
    if (!['queued', 'running', 'dispatching'].includes(row.state)) return row
    // A reserved run that is executing its managed precheck has no scheduler
    // linkage yet; never treat the precheck wait as a stale dispatch receipt.
    if (row.state === 'dispatching' && this.activePrechecks.has(row.id)) return row
    let nextState = row.state
    let nextError = row.error
    if (row.cancel_requested_at && ['queued', 'running', 'dispatching'].includes(row.state)) {
      nextState = 'canceled'
      nextError = row.error || '用户已取消本次运行。'
    } else if (row.state === 'dispatching' && !row.scheduler_kind) {
      const started = Date.parse(row.started_at)
      if (Number.isFinite(started) && Date.now() - started > 60_000) {
        nextState = 'failed'
        nextError = '调度提交超过 60 秒未收到回执，可能因服务中断未完成；不会假定已执行或自动重试。'
      }
    } else if (row.scheduler_kind === 'task' && row.input_id) {
      const input = this.db
        .prepare('SELECT * FROM user_input_queue WHERE id = ?')
        .get(row.input_id) as
        | {
            state: string
            reason: string
            delivered_attempt_id: string | null
          }
        | undefined
      if (!input) {
        nextState = 'failed'
        nextError = `受控调度器未找到输入记录 ${row.input_id}。`
      } else if (input.state === 'accepted' || input.state === 'queued') {
        nextState = 'queued'
      } else if (input.state === 'delivered' || input.state === 'applied') {
        if (!input.delivered_attempt_id) {
          if (input.state === 'applied') {
            nextState = 'failed'
            nextError = '受控调度器已受理输入，但没有记录执行尝试，无法确认结果。'
          } else {
            nextState = 'queued'
          }
        } else {
          const attempt = this.db
            .prepare('SELECT outcome, recovery_state, run_id FROM run_attempts WHERE id = ?')
            .get(input.delivered_attempt_id) as
            | { outcome: string; recovery_state: string; run_id: string }
            | undefined
          if (!attempt) {
            nextState = 'failed'
            nextError = `受控调度器缺少执行尝试 ${input.delivered_attempt_id}。`
          } else if (attempt.outcome === 'pending') {
            nextState = 'running'
          } else if (attempt.outcome === 'completed' || attempt.outcome === 'passed') {
            nextState = 'completed'
            nextError = null
          } else if (attempt.outcome === 'canceled') {
            nextState = 'canceled'
            nextError = input.reason || '受控调度器尝试已停止或取消。'
          } else {
            const runRow = this.db
              .prepare('SELECT blocked_reason, last_event FROM runs WHERE id = ?')
              .get(attempt.run_id) as
              | { blocked_reason: string | null; last_event: string | null }
              | undefined
            nextState = 'failed'
            const recoveryNote =
              attempt.recovery_state === 'interrupted' || attempt.recovery_state === 'unknown'
                ? `（恢复状态：${attempt.recovery_state}，结果需人工核对）`
                : ''
            nextError =
              (runRow?.blocked_reason || runRow?.last_event || '受控调度器执行尝试失败。') +
              recoveryNote
          }
        }
      } else if (input.state === 'rejected') {
        nextState = 'failed'
        nextError = input.reason || '受控调度器拒绝了本次任务输入。'
      } else if (input.state === 'canceled') {
        nextState = 'canceled'
        nextError = input.reason || '任务输入已撤回或取消。'
      } else if (input.state === 'unknown') {
        nextState = 'unknown'
        nextError = input.reason || '结果未知，需要人工核对。'
      }
    } else if (row.scheduler_kind === 'reply' && row.scheduler_generation_id) {
      const generation = this.db
        .prepare('SELECT state, error_json FROM studio_generations WHERE id = ?')
        .get(row.scheduler_generation_id) as
        | { state: string; error_json: string | null }
        | undefined
      if (!generation) {
        nextState = 'failed'
        nextError = `受控生成记录 ${row.scheduler_generation_id} 不存在。`
      } else if (generation.state === 'queued') {
        nextState = 'queued'
      } else if (generation.state === 'streaming' || generation.state === 'stopping') {
        nextState = 'running'
      } else if (generation.state === 'completed') {
        if (generationIsFixture(this.db, row.scheduler_generation_id)) {
          nextState = 'failed'
          nextError = FIXTURE_REPLY_UNSUPPORTED
        } else {
          nextState = 'completed'
          nextError = null
        }
      } else if (generation.state === 'stopped') {
        nextState = 'canceled'
        nextError = '受控回复生成已停止。'
      } else if (generation.state === 'unknown') {
        nextState = 'unknown'
        nextError = '生成结果未知，需要人工核对。'
      } else {
        nextState = 'failed'
        nextError =
          generation.state === 'interrupted'
            ? '生成在服务重启或中断后结束，需要重新发起。'
            : extractGenerationError(generation.error_json)
      }
    } else if (row.scheduler_kind === 'ssh') {
      if (!row.ssh_task_id) {
        if (row.state === 'queued') {
          nextState = 'queued'
        } else {
          nextState = 'failed'
          nextError = '远程 SSH 任务尚未启动且没有排队记录。'
        }
      } else {
        const task = this.sshTaskSummary(row.ssh_task_id)
        if (!task) {
          nextState = 'failed'
          nextError = `远程 SSH 任务 ${row.ssh_task_id} 记录不存在。`
        } else {
          const outcome = this.sshTaskOutcome(task)
          if (outcome.state === 'running' && row.state === 'queued') {
            nextState = 'queued'
          } else {
            nextState = outcome.state
            nextError = outcome.error
          }
        }
      }
    } else {
      nextState = 'failed'
      nextError = '自动化运行缺少受控调度器关联标识，无法确认结果。'
    }

    if (
      ['queued', 'running', 'dispatching'].includes(nextState) &&
      !(nextState === 'queued' && row.scheduler_kind === 'ssh' && !row.ssh_task_id)
    ) {
      const automation = this.db
        .prepare('SELECT timeout_sec FROM studio_automations WHERE id = ?')
        .get(row.automation_id) as { timeout_sec: number | bigint } | undefined
      const timeoutSec = Number(automation?.timeout_sec ?? 60)
      const startedMs = Date.parse(row.started_at)
      if (
        Number.isFinite(startedMs) &&
        Number.isFinite(timeoutSec) &&
        timeoutSec > 0 &&
        Date.now() - startedMs >= timeoutSec * 1000
      ) {
        const timeoutReason = `执行超时：超过 ${timeoutSec} 秒未完成，已停止本次受控运行（不会记为成功）。`
        const stopNote = await this.stopTimedOutAutomationRunWork(row, timeoutReason)
        nextState = 'failed'
        nextError = stopNote ? `${timeoutReason} ${stopNote}` : timeoutReason
      }
    }

    const terminal = ['completed', 'failed', 'canceled', 'unknown'].includes(nextState)
    if (nextState === row.state && nextError === row.error) return row
    const now = nowIso()
    this.db
      .prepare(
        `UPDATE studio_automation_runs
         SET state = ?, error = ?, ended_at = COALESCE(ended_at, ?), updated_at = ?
         WHERE id = ?`,
      )
      .run(nextState, nextError, terminal ? now : null, now, row.id)
    this.emitRunUpdated(row.id, 1, nextState, row.conversation_id, { automationId: row.automation_id })
    const updated = this.requireAutomationRunRow(row.id)
    if (nextState === 'failed') {
      this.recordAutomationFailureAndRetry(updated, now)
    }
    return updated
  }

  async runAutomation(
    automationId: string,
    body: z.infer<typeof automationRunSchema>,
  ): Promise<AutomationRunDetail> {
    const automation = this.requireAutomationRow(automationId)
    if (Number(body.expectedVersion) !== Number(automation.version)) {
      throw versionConflict('定时任务', automationId, Number(body.expectedVersion), Number(automation.version))
    }
    const dryRun = body.dryRun !== false
    if (!dryRun && !Boolean(automation.enabled)) {
      throw new ApiError(
        422,
        'INVALID_STATE_TRANSITION',
        '定时任务已停用，不能手动正式运行；请先启用任务或改用试运行。',
        'The automation is disabled and cannot be run formally; enable it or use a dry run.',
        { automationId, enabled: false, dryRun: false },
      )
    }
    let clock = new Date()
    if (body.now !== undefined) {
      const parsed = Date.parse(body.now)
      if (!Number.isFinite(parsed)) {
        throw validationError('now 必须是有效的 ISO 时间。', 'now must be a valid ISO timestamp.', {
          field: 'now',
        })
      }
      clock = new Date(parsed)
    }
    let clockIso = clock.toISOString()
    let previousRow: AutomationRunRow | undefined
    if (body.previousRunId) {
      previousRow = this.requireAutomationRunRow(body.previousRunId)
      if (previousRow.automation_id !== automationId) {
        throw notFound('定时任务运行', body.previousRunId)
      }
    }
    let scheduledAt = clockIso
    let existing = this.findAutomationRunBySchedule(automationId, scheduledAt)
    if (existing) {
      const canDedupe = dryRun
        ? existing.state === 'previewed'
        : existing.state !== 'previewed' && body.now !== undefined
      if (!canDedupe) {
        let guard = 0
        while (existing && guard < 100) {
          clock = new Date(clock.getTime() + 1)
          clockIso = clock.toISOString()
          scheduledAt = clockIso
          existing = this.findAutomationRunBySchedule(automationId, scheduledAt)
          guard += 1
        }
      }
    }
    if (existing) {
      const synced = await this.syncAutomationRunRow(existing)
      return this.mapRunDetail(synced)
    }
    let reserved = false
    const runId = makeId('AR')
    if (!dryRun) {
      try {
        this.reserveAutomationRun(automation, {
          runId,
          trigger: 'manual',
          scheduledAt,
          clockIso,
        })
        reserved = true
      } catch (caught) {
        if (isUniqueConstraintError(caught)) {
          const raced = this.findAutomationRunBySchedule(automationId, scheduledAt)
          if (raced) return this.mapRunDetail(await this.syncAutomationRunRow(raced))
        }
        throw caught
      }
    }
    try {
      const outcome = await this.executeAutomation(automation, {
        runId,
        trigger: 'manual',
        scheduledAt,
        dryRun,
        ...(previousRow ? { previousRow } : {}),
        clock,
        clockIso,
        updateNextRunAt: false,
        ...(reserved ? { reserved: true } : {}),
      })
      this.emitRunUpdated(outcome.run.runId, 1, outcome.run.state, outcome.run.conversationId, {
        automationId,
      })
      return outcome.run
    } catch (caught) {
      if (isUniqueConstraintError(caught)) {
        const raced = this.findAutomationRunBySchedule(automationId, scheduledAt)
        if (raced) return this.mapRunDetail(await this.syncAutomationRunRow(raced))
      }
      throw caught
    }
  }

  async listAutomationRuns(
    automationId: string,
    query: z.infer<typeof listQuerySchema>,
  ): Promise<{ items: AutomationRunDetail[]; nextCursor: string | null }> {
    this.requireAutomationRow(automationId)
    const limit = query.limit
    const offset = query.cursor ? Number(query.cursor) : 0
    const rows = (
      limit === undefined
        ? (this.db
            .prepare(
              'SELECT * FROM studio_automation_runs WHERE automation_id = ? ORDER BY created_at DESC, rowid DESC',
            )
            .all(automationId) as unknown as AutomationRunRow[])
        : (this.db
            .prepare(
              'SELECT * FROM studio_automation_runs WHERE automation_id = ? ORDER BY created_at DESC, rowid DESC LIMIT ? OFFSET ?',
            )
            .all(automationId, limit + 1, offset) as unknown as AutomationRunRow[])
    )
    const items = [...rows]
    let nextCursor: string | null = null
    if (limit !== undefined && items.length > limit) {
      items.pop()
      nextCursor = String(offset + limit)
    }
    for (const item of items) {
      if (['queued', 'running', 'dispatching'].includes(item.state)) {
        await this.syncAutomationRunRow(item)
      }
    }
    return {
      items: items.map((item) => this.mapRunDetail(this.requireAutomationRunRow(item.id))),
      nextCursor,
    }
  }

  async getAutomationRun(automationId: string, runId: string): Promise<AutomationRunDetail> {
    this.requireAutomationRow(automationId)
    const row = this.requireAutomationRunRow(runId)
    if (row.automation_id !== automationId) throw notFound('定时任务运行', runId)
    return this.mapRunDetail(await this.syncAutomationRunRow(row))
  }

  cancelAutomationRetry(
    automationId: string,
    runId: string,
  ): { run: AutomationRunDetail } {
    this.requireAutomationRow(automationId)
    const row = this.requireAutomationRunRow(runId)
    if (row.automation_id !== automationId) throw notFound('定时任务运行', runId)
    if (row.state !== 'retry_scheduled') {
      throw new ApiError(
        409,
        'INVALID_STATE_TRANSITION',
        '只有等待自动重试的运行可以取消重试。',
        'Only a run waiting for an automatic retry can have its retry canceled.',
        { runId, state: row.state },
      )
    }
    const now = nowIso()
    const result = this.db
      .prepare(
        `UPDATE studio_automation_runs
         SET state = 'canceled', error = ?, ended_at = COALESCE(ended_at, ?), updated_at = ?
         WHERE id = ? AND automation_id = ? AND state = 'retry_scheduled'`,
      )
      .run('用户已取消自动重试。', now, now, runId, automationId)
    if (Number(result.changes) !== 1) {
      const current = this.requireAutomationRunRow(runId)
      if (current.state !== 'canceled') {
        throw new ApiError(
          409,
          'INVALID_STATE_TRANSITION',
          '该重试状态已变化，请刷新运行记录后重试。',
          'The retry state changed. Refresh the run history and try again.',
          { runId, state: current.state },
        )
      }
    }
    return { run: this.mapRunDetail(this.requireAutomationRunRow(runId)) }
  }

  async approveAutomationRun(
    automationId: string,
    runId: string,
    body: z.infer<typeof automationRunApprovalSchema>,
  ): Promise<{ run: AutomationRunDetail }> {
    this.requireAutomationRow(automationId)
    const initial = this.requireAutomationRunRow(runId)
    if (initial.automation_id !== automationId) throw notFound('定时任务运行', runId)
    return this.withAutomationRunLock(runId, async () => {
      const row = this.requireAutomationRunRow(runId)
      if (row.automation_id !== automationId) throw notFound('定时任务运行', runId)
      if (row.state !== 'awaiting_approval') {
        throw new ApiError(
          409,
          'INVALID_STATE_TRANSITION',
          '只有等待人工批准的远程运行可以审批。',
          'Only a remote run awaiting approval can be approved or rejected.',
          { runId, state: row.state },
        )
      }
      const automation = this.requireAutomationRow(automationId)
      const now = nowIso()
      const reason =
        typeof body.reason === 'string' && body.reason.trim()
          ? body.reason.trim().slice(0, 500)
          : null
      if (body.action === 'reject') {
        const rejected = this.updateAutomationRunSsh(runId, {
          state: 'canceled',
          error: reason ? `审批被拒绝：${reason}` : '审批被拒绝，未启动远程任务。',
          approvalDecidedAt: now,
          approvalReason: reason ?? 'rejected',
          clockIso: now,
          ended: true,
        })
        this.emitRunUpdated(runId, 1, rejected.state, rejected.conversation_id, { automationId })
        return { run: this.mapRunDetail(rejected) }
      }
      if (!Boolean(automation.enabled)) {
        throw new ApiError(
          409,
          'INVALID_STATE_TRANSITION',
          '定时任务已停用，不能批准远程运行；请先启用任务或拒绝本次运行。',
          'The automation is disabled; enable it or reject this run before approving.',
          { automationId, runId },
        )
      }
      const approved = this.updateAutomationRunSsh(runId, {
        state: 'dispatching',
        error: null,
        approvalDecidedAt: now,
        approvalReason: reason ?? 'approved',
        clockIso: now,
        ended: false,
      })
      const ssh = parseAutomationSsh(automation.ssh_json)
      if (!ssh) {
        const failed = this.updateAutomationRunSsh(runId, {
          state: 'failed',
          error: '定时任务缺少 SSH 调度配置，无法派发远程任务。',
          clockIso: now,
          ended: true,
        })
        this.emitRunUpdated(runId, 1, failed.state, failed.conversation_id, { automationId })
        return { run: this.mapRunDetail(failed) }
      }
      const precheckResult = parseJson<PrecheckResult | null>(approved.precheck_result_json, null)
      const rowAfter = await this.dispatchSshAutomationRun(automation, ssh, runId, {
        trigger: approved.trigger,
        scheduledAt: approved.scheduled_at,
        clock: new Date(now),
        clockIso: now,
        updateNextRunAt: false,
        updateTimestamps: false,
        precheckResult,
      })
      this.emitRunUpdated(runId, 2, rowAfter.state, rowAfter.conversation_id, { automationId })
      return { run: this.mapRunDetail(rowAfter) }
    })
  }

  async cancelAutomationRun(
    automationId: string,
    runId: string,
    body: z.infer<typeof automationRunCancelSchema> = {},
  ): Promise<{ run: AutomationRunDetail }> {
    this.requireAutomationRow(automationId)
    const initial = this.requireAutomationRunRow(runId)
    if (initial.automation_id !== automationId) throw notFound('定时任务运行', runId)
    return this.withAutomationRunLock(runId, async () => {
      const row = this.requireAutomationRunRow(runId)
      if (row.automation_id !== automationId) throw notFound('定时任务运行', runId)
      if (row.state === 'canceled') return { run: this.mapRunDetail(row) }
      const now = nowIso()
      const rawReason =
        typeof body.reason === 'string' && body.reason.trim()
          ? body.reason.trim().slice(0, 500)
          : '用户已取消本次运行。'
      if (row.state === 'retry_scheduled') {
        const result = this.db
          .prepare(
            `UPDATE studio_automation_runs
             SET state = 'canceled', error = ?, cancel_requested_at = ?, ended_at = COALESCE(ended_at, ?), updated_at = ?
             WHERE id = ? AND state = 'retry_scheduled'`,
          )
          .run(rawReason, now, now, now, runId)
        if (Number(result.changes) !== 1) {
          const current = this.requireAutomationRunRow(runId)
          if (current.state !== 'canceled') {
            throw new ApiError(
              409,
              'INVALID_STATE_TRANSITION',
              '该运行状态已变化，请刷新运行记录后重试。',
              'The run state changed. Refresh and try again.',
              { runId, state: current.state },
            )
          }
        }
        this.emitRunUpdated(runId, 1, 'canceled', row.conversation_id, { automationId })
        return { run: this.mapRunDetail(this.requireAutomationRunRow(runId)) }
      }
      const activeStates = ['awaiting_approval', 'dispatching', 'queued', 'running']
      if (!activeStates.includes(row.state)) {
        throw new ApiError(
          409,
          'INVALID_STATE_TRANSITION',
          `运行已处于终态 ${row.state}，不能取消。`,
          `The run is already terminal (${row.state}) and cannot be canceled.`,
          { runId, state: row.state },
        )
      }
      const pendingError = `已请求取消：${rawReason}`
      this.db
        .prepare(
          `UPDATE studio_automation_runs
           SET cancel_requested_at = ?, error = ?, updated_at = ?
           WHERE id = ? AND state IN ('awaiting_approval','dispatching','queued','running')`,
        )
        .run(now, pendingError, now, runId)
      const stopNote = await this.stopTimedOutAutomationRunWork(row, rawReason)
      const finalNow = nowIso()
      const finalError = this.truncateRunError(stopNote ? `${pendingError} ${stopNote}` : pendingError)
      this.db
        .prepare(
          `UPDATE studio_automation_runs
           SET state = 'canceled', error = ?, ended_at = COALESCE(ended_at, ?),
               cancel_requested_at = COALESCE(cancel_requested_at, ?), updated_at = ?
           WHERE id = ? AND state IN ('awaiting_approval','dispatching','queued','running')`,
        )
        .run(finalError, finalNow, finalNow, finalNow, runId)
      this.emitRunUpdated(runId, 1, 'canceled', row.conversation_id, { automationId })
      return { run: this.mapRunDetail(this.requireAutomationRunRow(runId)) }
    })
  }

  private enqueueRuntime<T>(task: () => Promise<T>): Promise<T> {
    const result = this.runtimeChain.catch(() => undefined).then(task)
    this.runtimeChain = result.then(
      () => undefined,
      () => undefined,
    )
    return result
  }

  private async advanceRuntimeOnce(nowDate: Date): Promise<void> {
    const pendingAutomationRuns = this.db
      .prepare(
        "SELECT * FROM studio_automation_runs WHERE state IN ('queued','running','dispatching')",
      )
      .all() as unknown as AutomationRunRow[]
    for (const pending of pendingAutomationRuns) {
      const current = this.requireAutomationRunRow(pending.id)
      await this.syncAutomationRunRow(current)
    }
    // Dispatch queued SSH runs (FIFO) while each remote project's concurrency
    // budget allows; slots freed by completed/failed runs are reused here.
    const queuedSshRuns = this.db
      .prepare(
        `SELECT * FROM studio_automation_runs
         WHERE state = 'queued' AND scheduler_kind = 'ssh' AND ssh_task_id IS NULL
           AND cancel_requested_at IS NULL
         ORDER BY created_at ASC, rowid ASC`,
      )
      .all() as unknown as AutomationRunRow[]
    const nowIsoValue = nowDate.toISOString()
    for (const pending of queuedSshRuns) {
      const fresh = this.requireAutomationRunRow(pending.id)
      if (fresh.state !== 'queued' || fresh.ssh_task_id || fresh.cancel_requested_at) continue
      const automation = this.db
        .prepare('SELECT * FROM studio_automations WHERE id = ?')
        .get(fresh.automation_id) as AutomationRow | undefined
      if (!automation) {
        const failed = this.updateAutomationRunSsh(fresh.id, {
          state: 'failed',
          error: '定时任务不存在，取消排队中的远程运行。',
          clockIso: nowIsoValue,
          ended: true,
        })
        this.emitRunUpdated(fresh.id, 1, failed.state, failed.conversation_id, {
          automationId: fresh.automation_id,
        })
        continue
      }
      if (!Boolean(automation.enabled)) {
        const canceled = this.updateAutomationRunSsh(fresh.id, {
          state: 'canceled',
          error: '定时任务已停用，取消排队中的远程运行。',
          clockIso: nowIsoValue,
          ended: true,
        })
        this.emitRunUpdated(fresh.id, 1, canceled.state, canceled.conversation_id, {
          automationId: fresh.automation_id,
        })
        continue
      }
      const ssh = parseAutomationSsh(automation.ssh_json)
      if (!ssh) {
        const failed = this.updateAutomationRunSsh(fresh.id, {
          state: 'failed',
          error: '定时任务缺少 SSH 调度配置，无法派发排队中的远程运行。',
          clockIso: nowIsoValue,
          ended: true,
        })
        this.recordAutomationFailureAndRetry(failed, nowIsoValue)
        this.emitRunUpdated(fresh.id, 1, failed.state, failed.conversation_id, {
          automationId: fresh.automation_id,
        })
        continue
      }
      try {
        const dispatched = await this.withAutomationRunLock(fresh.id, async () => {
          const locked = this.requireAutomationRunRow(fresh.id)
          if (locked.state !== 'queued' || locked.ssh_task_id || locked.cancel_requested_at) {
            return locked
          }
          return this.dispatchSshAutomationRun(automation, ssh, fresh.id, {
            trigger: fresh.trigger,
            scheduledAt: fresh.scheduled_at,
            clock: nowDate,
            clockIso: nowIsoValue,
            updateNextRunAt: false,
            updateTimestamps: false,
            precheckResult: parseJson<PrecheckResult | null>(fresh.precheck_result_json, null),
          })
        })
        if (dispatched.state !== 'queued' || dispatched.ssh_task_id) {
          this.emitRunUpdated(fresh.id, 1, dispatched.state, dispatched.conversation_id, {
            automationId: fresh.automation_id,
          })
        }
      } catch (caught) {
        const failed = this.updateAutomationRunSsh(fresh.id, {
          state: 'failed',
          error: this.truncateRunError(`派发排队中的远程 SSH 运行失败：${errorMessage(caught)}`),
          clockIso: nowIsoValue,
          ended: true,
        })
        this.recordAutomationFailureAndRetry(failed, nowIsoValue)
        this.emitRunUpdated(fresh.id, 1, failed.state, failed.conversation_id, {
          automationId: fresh.automation_id,
        })
      }
    }
    const activeWorkflowRuns = this.db
      .prepare(
        `SELECT id FROM studio_workflow_runs
         WHERE preview = 0 AND state IN ('planning','queued','running','paused','waiting_decision','waiting_reply')`,
      )
      .all() as Array<{ id: string }>
    for (const run of activeWorkflowRuns) {
      try {
        await this.withRunLock(run.id, () => this.syncRunLocked(run.id))
      } catch {
        // A single run sync failure must not stop runtime advancement.
      }
    }
  }

  async recoverOnStart(
    now: Date | string = new Date(),
  ): Promise<{ failedDispatches: number; synced: number }> {
    const nowDate = now instanceof Date ? now : new Date(now)
    const nowIsoValue = nowDate.toISOString()
    let failedDispatches = 0
    let synced = 0
    const pending = this.db
      .prepare(
        `SELECT * FROM studio_automation_runs
         WHERE state IN ('dispatching','queued','running')
         ORDER BY created_at ASC, rowid ASC`,
      )
      .all() as unknown as AutomationRunRow[]
    for (const item of pending) {
      const row = this.requireAutomationRunRow(item.id)
      if (row.state === 'dispatching' && !row.scheduler_kind && !this.activePrechecks.has(row.id)) {
        const failed = this.updateAutomationRunExecution(row.id, {
          state: 'failed',
          precheckResult: null,
          conversationId: null,
          turnId: null,
          inputId: null,
          schedulerKind: null,
          generationId: null,
          reused: false,
          error: '服务在调度派发完成前重启，本次运行未启动；不会伪装已执行。',
          clockIso: nowIsoValue,
          ended: true,
        })
        this.recordAutomationFailureAndRetry(failed, nowIsoValue)
        this.emitRunUpdated(failed.id, 1, failed.state, failed.conversation_id, {
          automationId: failed.automation_id,
        })
        failedDispatches += 1
        continue
      }
      try {
        const syncedRow = await this.syncAutomationRunRow(row)
        if (syncedRow.state !== row.state) synced += 1
      } catch {
        // Recovery of one run must not block startup.
      }
    }
    this.runtime = {
      ...this.runtime,
      recovery: { at: nowIsoValue, failedDispatches, synced },
    }
    return { failedDispatches, synced }
  }

  async advanceRuntime(now: Date | string = new Date()): Promise<void> {
    const nowDate = now instanceof Date ? now : new Date(now)
    return this.enqueueRuntime(() => this.advanceRuntimeOnce(nowDate))
  }

  async tick(now: Date | string = new Date()): Promise<{ processed: number; runs: AutomationRunDetail[] }> {
    return this.enqueueRuntime(() => this.tickOnce(now))
  }

  private async tickOnce(now: Date | string): Promise<{ processed: number; runs: AutomationRunDetail[] }> {
    const nowDate = now instanceof Date ? now : new Date(now)
    const nowIsoValue = nowDate.toISOString()
    await this.advanceRuntimeOnce(nowDate)
    const dueRows = this.db
      .prepare(
        `SELECT * FROM studio_automations
         WHERE enabled = 1 AND next_run_at IS NOT NULL AND next_run_at <= ?
         ORDER BY next_run_at ASC, rowid ASC`,
      )
      .all(nowIsoValue) as unknown as AutomationRow[]
    const runs: AutomationRunDetail[] = []
    for (const due of dueRows) {
      const dueAt = due.next_run_at
      if (!dueAt) continue
      const claim = this.db.transaction(() => {
        const current = this.db.prepare('SELECT * FROM studio_automations WHERE id = ?').get(due.id) as
          | AutomationRow
          | undefined
        if (!current || !Boolean(current.enabled) || current.next_run_at !== dueAt) return null
        const existing = this.findAutomationRunBySchedule(current.id, dueAt)
        const fromDate = new Date(Math.max(nowDate.getTime(), Date.parse(dueAt) || nowDate.getTime()))
        const next = computeNextRunAt(this.automationDefFromRow(current), fromDate)
        if (existing) {
          this.db
            .prepare(
              `UPDATE studio_automations
               SET next_run_at = ?, last_run_at = COALESCE(last_run_at, ?), updated_at = ?
               WHERE id = ? AND next_run_at = ?`,
            )
            .run(next, nowIsoValue, nowIsoValue, current.id, dueAt)
          return { kind: 'existing' as const, existing }
        }
        const dueMs = Date.parse(dueAt)
        const missedGraceMs =
          STUDIO_AUTOMATION_MISSED_GRACE_MINUTES * 60_000 + AUTOMATION_MISSED_GRACE_EXTRA_MS
        if (Number.isFinite(dueMs) && nowDate.getTime() - dueMs > missedGraceMs) {
          const runId = makeId('AR')
          const missedRow = this.insertAutomationRunRow(current, {
            runId,
            trigger: 'scheduled',
            scheduledAt: dueAt,
            state: 'skipped_missed',
            precheckResult: null,
            conversationId: null,
            turnId: null,
            inputId: null,
            schedulerKind: null,
            generationId: null,
            preview: false,
            reused: false,
            error: `已超过错过运行宽限期（${STUDIO_AUTOMATION_MISSED_GRACE_MINUTES} 分钟），本次未补跑，已推进到下一次计划。`,
            clockIso: nowIsoValue,
            ended: true,
          })
          const advancedMissed = this.db
            .prepare(
              `UPDATE studio_automations
               SET next_run_at = ?, updated_at = ?
               WHERE id = ? AND next_run_at = ?`,
            )
            .run(next, nowIsoValue, current.id, dueAt)
          if (Number(advancedMissed.changes) !== 1) return null
          return { kind: 'missed' as const, row: missedRow }
        }
        const advanced = this.db
          .prepare(
            `UPDATE studio_automations
             SET last_run_at = ?, next_run_at = ?, updated_at = ?
             WHERE id = ? AND next_run_at = ?`,
          )
          .run(nowIsoValue, next, nowIsoValue, current.id, dueAt)
        if (Number(advanced.changes) !== 1) return null
        const runId = makeId('AR')
        const row = this.reserveAutomationRun(current, {
          runId,
          trigger: 'scheduled',
          scheduledAt: dueAt,
          clockIso: nowIsoValue,
        })
        return { kind: 'reserved' as const, automation: current, runId, row }
      })
      if (!claim) continue
      if (claim.kind === 'existing') {
        const synced = await this.syncAutomationRunRow(claim.existing)
        runs.push(this.mapRunDetail(synced))
        continue
      }
      if (claim.kind === 'missed') {
        this.emitRunUpdated(claim.row.id, 1, claim.row.state, claim.row.conversation_id, {
          automationId: claim.row.automation_id,
        })
        runs.push(this.mapRunDetail(claim.row))
        continue
      }
      let outcome: { run: AutomationRunDetail; created: boolean }
      try {
        outcome = await this.executeAutomation(claim.automation, {
          runId: claim.runId,
          trigger: 'scheduled',
          scheduledAt: dueAt,
          dryRun: false,
          clock: nowDate,
          clockIso: nowIsoValue,
          updateNextRunAt: true,
          reserved: true,
          updateTimestamps: false,
        })
      } catch (caught) {
        const failed = this.updateAutomationRunExecution(claim.runId, {
          state: 'failed',
          precheckResult: null,
          conversationId: null,
          turnId: null,
          inputId: null,
          schedulerKind: null,
          generationId: null,
          reused: false,
          error: caught instanceof Error ? caught.message : String(caught),
          clockIso: nowIsoValue,
          ended: true,
        })
        this.recordAutomationFailureAndRetry(failed, nowIsoValue)
        outcome = { run: this.mapRunDetail(failed), created: true }
      }
      this.emitRunUpdated(outcome.run.runId, 1, outcome.run.state, outcome.run.conversationId, {
        automationId: outcome.run.automationId,
      })
      runs.push(outcome.run)
    }

    // Automatic retries are normal scheduler runs: due retry rows are claimed
    // under the same runtime chain, deduped by state and retry_of_run_id, and
    // only executed while the owning automation is still enabled.
    const dueRetries = this.db
      .prepare(
        `SELECT * FROM studio_automation_runs
         WHERE state = 'retry_scheduled' AND scheduled_at <= ?
         ORDER BY scheduled_at ASC, rowid ASC`,
      )
      .all(nowIsoValue) as unknown as AutomationRunRow[]
    for (const pending of dueRetries) {
      const claim = this.db.transaction(() => {
        const current = this.db
          .prepare('SELECT * FROM studio_automation_runs WHERE id = ?')
          .get(pending.id) as AutomationRunRow | undefined
        if (!current || current.state !== 'retry_scheduled') return null
        const automation = this.db
          .prepare('SELECT * FROM studio_automations WHERE id = ?')
          .get(current.automation_id) as AutomationRow | undefined
        const cancel = (reason: string) => {
          this.db
            .prepare(
              `UPDATE studio_automation_runs
               SET state = 'canceled', error = ?, ended_at = COALESCE(ended_at, ?), updated_at = ?
               WHERE id = ? AND state = 'retry_scheduled'`,
            )
            .run(reason, nowIsoValue, nowIsoValue, current.id)
          return { kind: 'canceled' as const, row: this.requireAutomationRunRow(current.id) }
        }
        if (!automation) return cancel('定时任务不存在，取消计划中的自动重试。')
        if (!Boolean(automation.enabled)) return cancel('定时任务已停用，取消计划中的自动重试。')
        if (Number(current.retry_attempt ?? 0) > Number(automation.retry_max ?? 0)) {
          return cancel('自动重试次数超过当前重试上限，已取消计划中的自动重试。')
        }
        const startedAt = nowIso()
        const claimed = this.db
          .prepare(
            `UPDATE studio_automation_runs
             SET state = 'dispatching', started_at = ?, error = NULL, updated_at = ?,
                 owner_json = ?, project_ids_json = ?, space_id = ?, definition_version = ?
             WHERE id = ? AND state = 'retry_scheduled'`,
          )
          .run(
            startedAt,
            startedAt,
            automation.owner_json,
            automation.project_ids_json,
            automation.space_id,
            Number(automation.version),
            current.id,
          )
        if (Number(claimed.changes) !== 1) return null
        return {
          kind: 'claimed' as const,
          automation,
          runId: current.id,
          scheduledAt: current.scheduled_at,
        }
      })
      if (!claim) continue
      if (claim.kind === 'canceled') {
        this.emitRunUpdated(claim.row.id, 1, claim.row.state, claim.row.conversation_id, {
          automationId: claim.row.automation_id,
        })
        runs.push(this.mapRunDetail(claim.row))
        continue
      }
      let outcome: { run: AutomationRunDetail; created: boolean }
      try {
        outcome = await this.executeAutomation(claim.automation, {
          runId: claim.runId,
          trigger: 'retry',
          scheduledAt: claim.scheduledAt,
          dryRun: false,
          clock: nowDate,
          clockIso: nowIsoValue,
          updateNextRunAt: false,
          reserved: true,
          updateTimestamps: true,
        })
      } catch (caught) {
        const failed = this.updateAutomationRunExecution(claim.runId, {
          state: 'failed',
          precheckResult: null,
          conversationId: null,
          turnId: null,
          inputId: null,
          schedulerKind: null,
          generationId: null,
          reused: false,
          error: caught instanceof Error ? caught.message : String(caught),
          clockIso: nowIsoValue,
          ended: true,
        })
        this.recordAutomationFailureAndRetry(failed, nowIsoValue)
        outcome = { run: this.mapRunDetail(failed), created: true }
      }
      this.emitRunUpdated(outcome.run.runId, 1, outcome.run.state, outcome.run.conversationId, {
        automationId: outcome.run.automationId,
      })
      runs.push(outcome.run)
    }
    return { processed: runs.length, runs }
  }

}
// ---------------------------------------------------------------------------
// Routes
// ---------------------------------------------------------------------------

export function registerStudioWorkflowRoutes(
  app: FastifyInstance,
  services: RelayServices,
  prefix = '/api/v1',
  options: {
    tickIntervalMs?: number
    advanceIntervalMs?: number
    sshRuntime?: WorkflowSshRuntimePort
    daemonController?: StudioAutomationDaemonController
  } = {},
): StudioWorkflowService {
  ensureStudioWorkflowSchema(services.db)
  const sshRuntime =
    options.sshRuntime ??
    (app as unknown as { studioSshRuntime?: WorkflowSshRuntimePort }).studioSshRuntime
  const service = new StudioWorkflowService({
    db: services.db,
    events: services.events,
    studio: services.studio,
    conversations: services.conversations,
    ...(sshRuntime ? { sshRuntime } : {}),
  })
  const daemonController =
    options.daemonController ??
    new StudioAutomationDaemonController({
      env: services.env,
    })
  const runtimeWithDaemon = () => ({
    ...service.runtimeStatus(),
    residentDaemon: daemonController.status(service.residentDaemonSetting()),
  })
  const envControlsSchedule =
    options.tickIntervalMs !== undefined ||
    Boolean((process.env[STUDIO_RUNTIME_TICK_ENV] ?? '').trim())
  const advanceIntervalMs =
    options.advanceIntervalMs !== undefined &&
    Number.isFinite(options.advanceIntervalMs) &&
    options.advanceIntervalMs > 0
      ? Math.max(50, Math.floor(options.advanceIntervalMs))
      : RUNTIME_ADVANCE_INTERVAL_MS
  let scheduleTimer: NodeJS.Timeout | undefined
  const stopScheduleTimer = () => {
    if (scheduleTimer) clearInterval(scheduleTimer)
    scheduleTimer = undefined
    service.updateRuntimeStatus({ schedulerRunning: false })
  }
  const startScheduleTimer = (intervalMs: number) => {
    if (scheduleTimer) clearInterval(scheduleTimer)
    scheduleTimer = setInterval(() => {
      void service.tick(new Date()).catch(() => {
        // Ticker failures must never crash the control plane.
      })
    }, intervalMs)
    scheduleTimer.unref?.()
    service.updateRuntimeStatus({ schedulerRunning: true })
  }
  const applyRuntimeSchedule = () => {
    const settingEnabled = service.automationSchedulerSetting()
    const scheduleConfig = resolveRuntimeScheduleConfig({ ...options, settingEnabled })
    const runtimeNote = scheduleConfig.scheduleEnabled
      ? scheduleConfig.activation === 'setting'
        ? `定时自动调度已开启（每 ${scheduleConfig.scheduleIntervalMs} ms 检查）：应用运行期间按周期触发到期规则；可开启后台常驻守护让应用退出后继续运行。`
        : `运行时定时调度已开启（${scheduleConfig.activation}，每 ${scheduleConfig.scheduleIntervalMs} ms）：应用运行期间按周期触发到期规则。`
      : scheduleConfig.invalidValue
        ? `环境变量 ${STUDIO_RUNTIME_TICK_ENV}=${scheduleConfig.configuredValue} 无效，定时自动触发保持关闭；请设为正整数毫秒并重启。手动提交的运行仍由应用内推进循环同步。`
        : `定时自动调度已关闭；手动提交的运行仍由应用内推进循环同步。可在自动化页面开启定时自动调度，或设置环境变量 ${STUDIO_RUNTIME_TICK_ENV} 为正整数毫秒并重启。`
    service.updateRuntimeStatus({
      ...scheduleConfig,
      settingEnabled,
      settingControllable: !envControlsSchedule,
      advanceIntervalMs,
      manualAdvanceEnabled: true,
      note: runtimeNote,
    })
    if (scheduleConfig.scheduleEnabled && scheduleConfig.scheduleIntervalMs) {
      startScheduleTimer(scheduleConfig.scheduleIntervalMs)
    } else {
      stopScheduleTimer()
    }
  }
  applyRuntimeSchedule()

  // Orca-style restart recovery: runs left mid-dispatch are settled honestly
  // and active runs are re-synced with their underlying scheduler records.
  void service.recoverOnStart(new Date()).catch(() => {
    // Recovery failures must never crash the control plane.
  })
  if (!isStudioDaemonProcess()) {
    void daemonController
      .applySetting(service.residentDaemonSetting())
      .then((status) => service.updateRuntimeStatus({ residentDaemon: status }))
      .catch(() => {
        // Daemon reachability never blocks startup; status still reports errors.
      })
  }
  // The detached daemon shares SQLite with the UI backend; poll the persisted
  // scheduler toggle so both processes converge within a couple of seconds.
  let observedSchedulerSetting = service.automationSchedulerSetting()
  const settingsPollTimer = setInterval(() => {
    const nextSetting = service.automationSchedulerSetting()
    if (nextSetting !== observedSchedulerSetting) {
      observedSchedulerSetting = nextSetting
      applyRuntimeSchedule()
    }
  }, 2_000)
  settingsPollTimer.unref?.()

  const advanceTimer = setInterval(() => {
    void service.advanceRuntime(new Date()).catch(() => {
      // Runtime advancement failures must never crash the control plane.
    })
  }, advanceIntervalMs)
  advanceTimer.unref?.()
  service.updateRuntimeStatus({ advanceTimerRunning: true })

  app.addHook('onClose', async () => {
    clearInterval(advanceTimer)
    clearInterval(settingsPollTimer)
    if (scheduleTimer) clearInterval(scheduleTimer)
    service.updateRuntimeStatus({
      advanceTimerRunning: false,
      schedulerRunning: false,
    })
  })
  ;(app as unknown as { studioWorkflowService?: StudioWorkflowService }).studioWorkflowService =
    service

  // 1. Goal-driven workflow plan.
  app.post(`${prefix}/studio/workflow-plans`, async (request, reply) => {
    return withStudioIdempotency(request, reply, services.db, 202, () => {
      const body = parseWith(workflowPlanSchema, request.body)
      return service.createWorkflowPlan(body)
    })
  })

  // 2. Manual workflow definitions.
  app.get(`${prefix}/studio/workflows`, async (request) => {
    const query = parseWith(listQuerySchema, request.query ?? {})
    return ok(service.listWorkflows(query))
  })

  app.post(`${prefix}/studio/workflows`, async (request, reply) => {
    return withStudioIdempotency(request, reply, services.db, 201, () => {
      const body = parseWith(createWorkflowSchema, request.body)
      return service.createWorkflow(body)
    })
  })

  app.get(`${prefix}/studio/workflows/:wid`, async (request) => {
    const { wid } = request.params as { wid: string }
    return ok(service.getWorkflow(wid))
  })

  const updateWorkflowHandler = async (request: FastifyRequest, reply: FastifyReply) => {
    const { wid } = request.params as { wid: string }
    return withStudioIdempotency(request, reply, services.db, 200, () => {
      const body = parseWith(updateWorkflowSchema, request.body)
      return service.updateWorkflow(wid, body)
    })
  }
  app.put(`${prefix}/studio/workflows/:wid`, updateWorkflowHandler)
  app.patch(`${prefix}/studio/workflows/:wid`, updateWorkflowHandler)

  // 3. Dispatch a workflow definition version.
  app.post(`${prefix}/studio/workflows/:wid/runs`, async (request, reply) => {
    const { wid } = request.params as { wid: string }
    return withStudioIdempotency(request, reply, services.db, 202, () => {
      const body = parseWith(workflowRunSchema, request.body)
      return service.createWorkflowRun(wid, body)
    })
  })

  app.get(`${prefix}/studio/workflows/:wid/runs`, async (request) => {
    const { wid } = request.params as { wid: string }
    const query = parseWith(listQuerySchema, request.query ?? {})
    return ok(await service.listWorkflowRuns(wid, query))
  })

  app.get(`${prefix}/studio/workflows/:wid/runs/:rid`, async (request) => {
    const { wid, rid } = request.params as { wid: string; rid: string }
    return ok(await service.getWorkflowRun(wid, rid))
  })

  // 4. Workflow run detail / events.
  app.get(`${prefix}/studio/workflow-runs/:rid`, async (request) => {
    const { rid } = request.params as { rid: string }
    return ok(await service.getRun(rid))
  })

  app.get(`${prefix}/studio/workflow-runs/:rid/events`, async (request) => {
    const { rid } = request.params as { rid: string }
    const query = parseWith(eventsQuerySchema, request.query ?? {})
    return ok(await service.listRunEvents(rid, query))
  })

  // 5. Workflow run actions.
  app.post(`${prefix}/studio/workflow-runs/:rid/actions`, async (request, reply) => {
    const { rid } = request.params as { rid: string }
    return withStudioIdempotency(request, reply, services.db, 200, () => {
      const body = parseWith(runActionSchema, request.body)
      return service.applyRunAction(rid, body)
    })
  })

  // 6. Automations CRUD and runtime status.
  app.get(`${prefix}/studio/automations/runtime`, async () => {
    return ok({ runtime: runtimeWithDaemon() })
  })

  app.patch(`${prefix}/studio/automations/runtime`, async (request, reply) => {
    return withStudioIdempotency(request, reply, services.db, 200, async () => {
      const body = parseWith(automationRuntimeUpdateSchema, request.body)
      if (body.scheduleEnabled !== undefined) {
        if (!service.runtimeStatus().settingControllable) {
          throw new ApiError(
            409,
            'INVALID_STATE_TRANSITION',
            `定时自动调度当前由 ${STUDIO_RUNTIME_TICK_ENV} 或服务启动参数控制，不能在页面切换；请移除该环境变量/参数后重启。`,
            `Automation scheduling is controlled by ${STUDIO_RUNTIME_TICK_ENV} or server options and cannot be toggled in the UI; remove it and restart.`,
          )
        }
        service.setAutomationSchedulerSetting(body.scheduleEnabled)
        applyRuntimeSchedule()
      }
      if (body.residentDaemonEnabled !== undefined) {
        service.setResidentDaemonSetting(body.residentDaemonEnabled)
        const status = await daemonController.applySetting(body.residentDaemonEnabled)
        service.updateRuntimeStatus({ residentDaemon: status })
      }
      return { runtime: runtimeWithDaemon() }
    })
  })

  app.get(`${prefix}/studio/automations`, async (request) => {
    const query = parseWith(listQuerySchema, request.query ?? {})
    return ok(service.listAutomations(query))
  })

  app.post(`${prefix}/studio/automations`, async (request, reply) => {
    return withStudioIdempotency(request, reply, services.db, 201, () => {
      const body = parseWith(createAutomationSchema, request.body)
      return service.createAutomation(body)
    })
  })

  app.get(`${prefix}/studio/automations/:automationId`, async (request) => {
    const { automationId } = request.params as { automationId: string }
    return ok(service.getAutomation(automationId))
  })

  app.patch(`${prefix}/studio/automations/:automationId`, async (request, reply) => {
    const { automationId } = request.params as { automationId: string }
    return withStudioIdempotency(request, reply, services.db, 200, () => {
      const body = parseWith(updateAutomationSchema, request.body)
      return service.updateAutomation(automationId, body)
    })
  })

  app.delete(`${prefix}/studio/automations/:automationId`, async (request, reply) => {
    const { automationId } = request.params as { automationId: string }
    return withStudioIdempotency(request, reply, services.db, 200, () => {
      const body = parseWith(deleteAutomationSchema, request.body ?? {})
      return service.deleteAutomation(automationId, body.expectedVersion)
    })
  })

  // 7. Automation runs (manual preview/formal trigger, history).
  app.post(`${prefix}/studio/automations/:automationId/runs`, async (request, reply) => {
    const { automationId } = request.params as { automationId: string }
    return withStudioIdempotency(request, reply, services.db, 202, () => {
      const body = parseWith(automationRunSchema, request.body)
      return service.runAutomation(automationId, body)
    })
  })

  app.get(`${prefix}/studio/automations/:automationId/runs`, async (request) => {
    const { automationId } = request.params as { automationId: string }
    const query = parseWith(listQuerySchema, request.query ?? {})
    return ok(await service.listAutomationRuns(automationId, query))
  })

  app.get(`${prefix}/studio/automations/:automationId/runs/:runId`, async (request) => {
    const { automationId, runId } = request.params as { automationId: string; runId: string }
    return ok(await service.getAutomationRun(automationId, runId))
  })

  app.post(
    `${prefix}/studio/automations/:automationId/runs/:runId/cancel-retry`,
    async (request, reply) => {
      const { automationId, runId } = request.params as { automationId: string; runId: string }
      return withStudioIdempotency(request, reply, services.db, 200, () =>
        service.cancelAutomationRetry(automationId, runId),
      )
    },
  )

  app.post(
    `${prefix}/studio/automations/:automationId/runs/:runId/cancel`,
    async (request, reply) => {
      const { automationId, runId } = request.params as { automationId: string; runId: string }
      return withStudioIdempotency(request, reply, services.db, 200, () => {
        const body = parseWith(automationRunCancelSchema, request.body ?? {})
        return service.cancelAutomationRun(automationId, runId, body)
      })
    },
  )

  app.post(
    `${prefix}/studio/automations/:automationId/runs/:runId/approval`,
    async (request, reply) => {
      const { automationId, runId } = request.params as { automationId: string; runId: string }
      return withStudioIdempotency(request, reply, services.db, 200, () => {
        const body = parseWith(automationRunApprovalSchema, request.body)
        return service.approveAutomationRun(automationId, runId, body)
      })
    },
  )

  return service
}
