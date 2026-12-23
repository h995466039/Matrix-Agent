import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify'
import { z } from 'zod'
import type { RelayDatabase } from '../db.js'
import type { EventBus } from '../events.js'
import { ApiError, notFound, type ErrorCode } from '../errors.js'
import { makeId, nowIso, parseJson } from '../util.js'
import { ok, parseWith } from '../routes/helpers.js'
import type { RelayServices } from '../routes/types.js'
import { withStudioIdempotency, requireStudioConversationRow } from './http.js'
import { seedStudioCatalog } from './catalog.js'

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
  time_zone TEXT NOT NULL,
  enabled INTEGER NOT NULL DEFAULT 1,
  precheck_json TEXT,
  timeout_sec INTEGER NOT NULL DEFAULT 60,
  reuse INTEGER NOT NULL DEFAULT 0,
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
  reused INTEGER NOT NULL DEFAULT 0,
  error TEXT,
  owner_json TEXT NOT NULL DEFAULT '{}',
  project_ids_json TEXT NOT NULL DEFAULT '[]',
  space_id TEXT,
  started_at TEXT NOT NULL,
  ended_at TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  UNIQUE(automation_id, scheduled_at)
);
CREATE INDEX IF NOT EXISTS idx_studio_automation_runs_automation ON studio_automation_runs(automation_id, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_studio_automation_runs_conversation ON studio_automation_runs(conversation_id);
`)
}

// ---------------------------------------------------------------------------
// Shared types & constants
// ---------------------------------------------------------------------------

const WORKFLOW_GRAPH_INVALID = 'WORKFLOW_GRAPH_INVALID' as ErrorCode
const ACTIVE_RUN_STATES = ['planning', 'running', 'paused', 'waiting_decision', 'waiting_reply'] as const
const TERMINAL_RUN_STATES = new Set(['completed', 'stopped', 'failed', 'rejected', 'canceled'])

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

interface RunAttempt {
  attemptId: string
  state: string
  inputs: unknown[]
  messages: AttemptMessage[]
  tools: unknown[]
  output: unknown
  error: string | null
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

type AutomationSchedule = 'weekdays' | 'daily' | 'weekly' | 'hourly' | 'manual'

interface PrecheckConfig {
  command?: string
  timeout?: number
}

interface PrecheckResult {
  exitCode: number
  timedOut: boolean
  durationMs: number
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
  time_zone: string
  enabled: number
  precheck_json: string | null
  timeout_sec: number
  reuse: number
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
  reused: number
  error: string | null
  owner_json: string
  project_ids_json: string
  space_id: string | null
  started_at: string
  ended_at: string | null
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
  timeZone: string
  enabled: boolean
  precheck: PrecheckConfig | null
  timeout: number
  reuse: boolean
  version: number
  nextRunAt: string | null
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
  reused: boolean
  error: string | null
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
  timeZone: string
  enabled: boolean
  precheck: PrecheckConfig | null
  timeout: number
  reuse: boolean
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
  timeZone: string
  enabled: boolean
}

export function computeNextRunAt(input: NextRunInput, from: Date = new Date()): string | null {
  if (!input.enabled || input.schedule === 'manual') return null
  if (!isValidTimeZone(input.timeZone)) return null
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
    conversationId: row.conversation_id,
    goal: row.goal,
    spaceId: row.space_id,
    spaceVersion: row.space_version === null ? null : Number(row.space_version),
    scope: parseJson<Record<string, unknown>>(row.scope_json, {}),
    workers: parseJson<Record<string, unknown>>(row.workers_json, {}),
    approval: row.approval,
    execute: Boolean(row.execute),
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

function mapAutomationItem(row: AutomationRow): AutomationItem {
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
    timeZone: row.time_zone,
    enabled: Boolean(row.enabled),
    precheck: parseJson<PrecheckConfig | null>(row.precheck_json, null),
    timeout: Number(row.timeout_sec),
    reuse: Boolean(row.reuse),
    version: Number(row.version),
    nextRunAt: row.next_run_at,
    lastRunAt: row.last_run_at,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  }
}

function mapAutomationRunRow(row: AutomationRunRow): AutomationRunDetail {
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
    reused: Boolean(row.reused),
    error: row.error,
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
      `SELECT id, kind, version, name, enabled FROM studio_targets
       WHERE kind = ? AND id = ? AND version = ? AND enabled = 1`,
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
      `SELECT id, kind, version, name, enabled FROM studio_targets
       WHERE enabled = 1 AND kind = ?
       ORDER BY CASE WHEN id = ? THEN 0 ELSE 1 END, id ASC, version DESC LIMIT 1`,
    )
    .get(kind, preferredId) as TargetRow | undefined
}

function getSpace(db: RelayDatabase, spaceId: string): { id: string; projectIds: string[] } | undefined {
  const row = db
    .prepare('SELECT id, project_ids_json FROM spaces WHERE id = ?')
    .get(spaceId) as { id: string; project_ids_json: string } | undefined
  if (!row) return undefined
  return { id: row.id, projectIds: Array.from(new Set(parseJson<string[]>(row.project_ids_json, []))) }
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

function dispatchReadySteps(
  steps: RunStep[],
  events: Array<{ kind: string; stepId?: string; attemptId?: string; text: string }>,
): boolean {
  let anyWaitingDecision = false
  for (const step of steps) {
    if (step.state !== 'pending') continue
    const deps = step.dependsOn ?? []
    const ready = deps.every((dependency) => {
      const upstream = steps.find((candidate) => candidate.stepId === dependency)
      return upstream?.state === 'completed'
    })
    if (!ready) continue
    if (isGate(step)) {
      const attempt = makeAttempt('waiting_decision')
      if (!Array.isArray(step.attempts)) step.attempts = []
      step.attempts.push(attempt)
      step.state = 'waiting_decision'
      anyWaitingDecision = true
      events.push({
        kind: 'gate',
        stepId: step.stepId,
        attemptId: attempt.attemptId,
        text: `等待审批：${step.title ?? step.stepId}`,
      })
    } else {
      const attempt = makeAttempt('running')
      if (!Array.isArray(step.attempts)) step.attempts = []
      step.attempts.push(attempt)
      step.state = 'running'
      events.push({
        kind: 'dispatch',
        stepId: step.stepId,
        attemptId: attempt.attemptId,
        text: `已派发步骤 ${step.stepId}`,
      })
    }
  }
  return anyWaitingDecision
}

function deriveRunState(steps: RunStep[]): string {
  if (steps.some((step) => step.state === 'waiting_decision')) return 'waiting_decision'
  if (steps.some((step) => step.state === 'running' || step.state === 'waiting_reply')) return 'running'
  if (steps.length > 0 && steps.every((step) => step.state === 'completed')) return 'completed'
  return 'running'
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
    conversationId: z.string().trim().min(1).max(128).optional(),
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
const scheduleSchema = z.enum(['weekdays', 'daily', 'weekly', 'hourly', 'manual'])

const createAutomationSchema = z
  .object({
    name: z.string().trim().min(1).max(120),
    owner: targetKeySchema,
    spaceId: z.string().trim().min(1).max(128).nullable().optional(),
    projectIds: z.array(z.string().trim().min(1).max(128)).max(20).optional(),
    instruction: z.string().trim().min(1).max(4000),
    schedule: scheduleSchema,
    at: atSchema,
    weekday: z.coerce.number().int().min(0).max(7).nullable().optional(),
    timeZone: timeZoneSchema,
    enabled: z.boolean().optional(),
    precheck: precheckSchema.nullable().optional(),
    timeout: z.coerce.number().int().min(1).max(3600).optional(),
    reuse: z.boolean().optional(),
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
    timeZone: timeZoneSchema.optional(),
    enabled: z.boolean().optional(),
    precheck: precheckSchema.nullable().optional(),
    timeout: z.coerce.number().int().min(1).max(3600).optional(),
    reuse: z.boolean().optional(),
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

type ServiceDeps = { db: RelayDatabase; events: EventBus }

export class StudioWorkflowService {
  readonly db: RelayDatabase
  readonly events: EventBus

  constructor(deps: ServiceDeps | RelayDatabase, events?: EventBus) {
    if ('prepare' in deps) {
      if (!events) throw new Error('StudioWorkflowService requires an EventBus.')
      this.db = deps
      this.events = events
    } else {
      this.db = deps.db
      this.events = deps.events
    }
    ensureStudioWorkflowSchema(this.db)
    seedStudioCatalog(this.db)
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

  createWorkflowPlan(body: WorkflowPlanInput): { runId: string; revision: number; state: string } {
    const existingConversationId = body.conversationId
    if (existingConversationId) {
      requireStudioConversationRow(this.db, existingConversationId)
    }

    const space = getSpace(this.db, body.spaceId)
    if (!space) throw notFound('协作空间', body.spaceId)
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
    const now = nowIso()

    // Build deterministic plan graph.
    const steps: RunStep[] = []
    const firstProject = projectIds[0]!
    steps.push({
      stepId: 'S1',
      title: '定位目标与范围',
      workerId,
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
      projectId: firstProject,
      dependsOn: needsGate ? ['GATE'] : [...branchIds],
      gate: false,
      state: 'pending',
      attempts: [],
      output: null,
      error: null,
    })

    const events: Array<{ kind: string; stepId?: string; attemptId?: string; text: string }> = [
      { kind: 'planning', text: `已生成编排计划：${body.goal}` },
    ]
    let state: string
    let startedAt: string | null = null
    const execute = body.execute ? 1 : 0

    if (!body.execute) {
      state = 'planned'
    } else if (needsGate) {
      // Deterministic in-process pre-gate execution: complete non-gate predecessors,
      // then park the run at the human decision gate.
      for (const step of steps) {
        if (step.stepId === 'GATE' || step.stepId === 'SUM') continue
        const output = { summary: `${step.title ?? step.stepId} 已完成`, stepId: step.stepId }
        const attempt = makeAttempt('completed', output)
        step.attempts.push(attempt)
        step.state = 'completed'
        step.output = output
      }
      const gateStep = steps.find((step) => step.stepId === 'GATE')!
      const gateAttempt = makeAttempt('waiting_decision')
      gateStep.attempts.push(gateAttempt)
      gateStep.state = 'waiting_decision'
      state = 'waiting_decision'
      startedAt = now
      events.push({
        kind: 'gate',
        stepId: 'GATE',
        attemptId: gateAttempt.attemptId,
        text: '等待汇总前审批',
      })
    } else {
      // Dispatch every ready root step.
      const rootSteps = steps.filter((step) => step.dependsOn.length === 0)
      for (const step of rootSteps) {
        const attempt = makeAttempt('running')
        step.attempts.push(attempt)
        step.state = 'running'
        events.push({
          kind: 'dispatch',
          stepId: step.stepId,
          attemptId: attempt.attemptId,
          text: `已派发步骤 ${step.stepId}`,
        })
      }
      state = 'running'
      startedAt = now
    }

    const runId = makeId('WF')
    const scopeStored = {
      mode: body.scope.mode,
      projectIds,
    }
    const workersStored = {
      mode: body.workers.mode,
      ...(body.workers.target ? { target: body.workers.target } : {}),
      workerId,
    }
    let finalConversationId = existingConversationId ?? ''
    this.db.transaction(() => {
      finalConversationId = existingConversationId ?? this.createEmptyStudioConversation(body.goal)
      this.db
        .prepare(
          `INSERT INTO studio_workflow_runs(
            id, workflow_id, conversation_id, goal, space_id, space_version, definition_version,
            scope_json, workers_json, approval, execute, state, revision, steps_json, summary, error,
            created_at, updated_at, started_at, ended_at
          ) VALUES (?, NULL, ?, ?, ?, ?, NULL, ?, ?, ?, ?, ?, 1, ?, NULL, NULL, ?, ?, ?, NULL)`,
        )
        .run(
          runId,
          finalConversationId,
          body.goal,
          body.spaceId,
          body.spaceVersion ?? null,
          JSON.stringify(scopeStored),
          JSON.stringify(workersStored),
          body.approval,
          execute,
          state,
          JSON.stringify(steps),
          now,
          now,
          startedAt,
        )
      for (const event of events) {
        appendRunEvent(this.db, runId, 1, event.kind, event.text, now, event.stepId ?? null, event.attemptId ?? null)
      }
    })
    this.emitRunUpdated(runId, 1, state, finalConversationId, { conversationId: finalConversationId })
    return { runId, revision: 1, state }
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

  createWorkflowRun(
    workflowId: string,
    body: z.infer<typeof workflowRunSchema>,
  ): { runId: string; revision: number; state: string; steps: RunStep[] } {
    const workflow = this.requireWorkflowRow(workflowId)
    if (Number(body.expectedVersion) !== Number(workflow.version)) {
      throw versionConflict('工作流', workflowId, Number(body.expectedVersion), Number(workflow.version))
    }
    requireStudioConversationRow(this.db, body.conversationId)
    const definitionSteps = parseJson<DefinitionStep[]>(workflow.steps_json, [])
    validateWorkflowGraph(definitionSteps)

    const now = nowIso()
    const runId = makeId('WF-R')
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
    const events: Array<{ kind: string; stepId?: string; attemptId?: string; text: string }> = []
    dispatchReadySteps(steps, events)

    const projectIds = parseJson<string[]>(workflow.project_ids_json, [])
    const state = 'running'
    this.db.transaction(() => {
      this.db
        .prepare(
          `INSERT INTO studio_workflow_runs(
            id, workflow_id, conversation_id, goal, space_id, space_version, definition_version,
            scope_json, workers_json, approval, execute, state, revision, steps_json, summary, error,
            created_at, updated_at, started_at, ended_at
          ) VALUES (?, ?, ?, ?, ?, NULL, ?, ?, ?, 'auto', 1, ?, 1, ?, NULL, NULL, ?, ?, ?, NULL)`,
        )
        .run(
          runId,
          workflow.id,
          body.conversationId,
          workflow.goal ?? '',
          workflow.space_id,
          Number(workflow.version),
          JSON.stringify({ projectIds }),
          JSON.stringify({ mode: 'workflow' }),
          state,
          JSON.stringify(steps),
          now,
          now,
          now,
        )
      for (const event of events) {
        appendRunEvent(this.db, runId, 1, event.kind, event.text, now, event.stepId ?? null, event.attemptId ?? null)
      }
    })
    this.emitRunUpdated(runId, 1, state, body.conversationId)
    return { runId, revision: 1, state, steps }
  }

  private requireRunRow(runId: string): WorkflowRunRow {
    const row = this.db.prepare('SELECT * FROM studio_workflow_runs WHERE id = ?').get(runId) as
      | WorkflowRunRow
      | undefined
    if (!row) throw notFound('工作流运行', runId)
    return row
  }

  getRun(runId: string): Record<string, unknown> {
    return mapWorkflowRunRow(this.requireRunRow(runId))
  }

  listWorkflowRuns(
    workflowId: string,
    query: z.infer<typeof listQuerySchema>,
  ): { items: Array<Record<string, unknown>>; nextCursor: string | null } {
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
    return { items: items.map(mapWorkflowRunRow), nextCursor }
  }

  getWorkflowRun(workflowId: string, runId: string): Record<string, unknown> {
    const workflow = this.requireWorkflowRow(workflowId)
    const run = this.requireRunRow(runId)
    if (run.workflow_id !== workflow.id) throw notFound('工作流运行', runId)
    return mapWorkflowRunRow(run)
  }

  listRunEvents(
    runId: string,
    query: z.infer<typeof eventsQuerySchema>,
  ): { items: Array<Record<string, unknown>>; nextAfter: number } {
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

  applyRunAction(
    runId: string,
    body: z.infer<typeof runActionSchema>,
  ): { runId: string; revision: number; state: string } {
    const now = nowIso()
    const outcome = this.db.transaction(() => {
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
      if (TERMINAL_RUN_STATES.has(row.state)) {
        throw new ApiError(
          422,
          'INVALID_STATE_TRANSITION',
          `运行已处于终态 ${row.state}，不能再执行动作 ${body.action}。`,
          `The run is already terminal (${row.state}); action ${body.action} is not allowed.`,
          { runId, state: row.state, action: body.action },
        )
      }
      const steps = parseJson<RunStep[]>(row.steps_json, [])
      const action = body.action
      let newState = row.state
      let endedAt = row.ended_at
      const extraEvents: Array<{ kind: string; stepId?: string; attemptId?: string; text: string }> = []
      let eventKind = action
      let eventStepId: string | null = null
      let eventAttemptId: string | null = null
      let eventText = body.reason ?? action

      const requireStepAndAttempt = (): { step: RunStep; attempt: RunAttempt; index: number } => {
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
        return { step, attempt: current, index: attempts.length - 1 }
      }

      if (action === 'message') {
        if (!body.message) {
          throw validationError('动作 message 必须提供 message。', 'Action message requires message.', {
            field: 'message',
            action,
          })
        }
        const { step, attempt } = requireStepAndAttempt()
        if (step.state !== 'waiting_reply' && step.state !== 'running') {
          throw new ApiError(
            422,
            'INVALID_STATE_TRANSITION',
            `步骤 ${step.stepId} 当前状态 ${step.state} 不能接收补充消息。`,
            `Step ${step.stepId} in state ${step.state} cannot accept a message.`,
            { runId, stepId: step.stepId, state: step.state },
          )
        }
        if (!Array.isArray(attempt.messages)) attempt.messages = []
        attempt.messages.push({ role: 'user', text: body.message, time: now })
        if (step.state === 'waiting_reply') {
          step.state = 'running'
          attempt.state = 'running'
        }
        if (row.state === 'waiting_reply') newState = 'running'
        eventKind = 'message'
        eventStepId = step.stepId
        eventAttemptId = attempt.attemptId
        eventText = body.message
      } else if (action === 'retry') {
        const { step, attempt } = requireStepAndAttempt()
        if (row.state === 'paused' || row.state === 'planned') {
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
        const nextAttempt = makeAttempt('running')
        nextAttempt.inputs = Array.isArray(attempt.inputs) ? [...attempt.inputs] : []
        if (body.message) nextAttempt.messages.push({ role: 'user', text: body.message, time: now })
        step.attempts.push(nextAttempt)
        step.state = 'running'
        step.error = null
        newState = deriveRunState(steps)
        eventKind = 'retry'
        eventStepId = step.stepId
        eventAttemptId = nextAttempt.attemptId
        eventText = body.message ?? `重试步骤 ${step.stepId}`
      } else if (action === 'pause') {
        if (row.state !== 'running' && row.state !== 'planning') {
          throw new ApiError(
            422,
            'INVALID_STATE_TRANSITION',
            `运行当前状态 ${row.state} 不能暂停。`,
            `Run in state ${row.state} cannot be paused.`,
            { runId, state: row.state },
          )
        }
        newState = 'paused'
        eventKind = 'pause'
        eventText = body.reason ?? '暂停运行'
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
        newState = 'running'
        eventKind = 'resume'
        eventText = body.reason ?? '恢复运行'
      } else if (action === 'stop') {
        newState = 'stopped'
        endedAt = now
        for (const step of steps) {
          if (step.state === 'running' || step.state === 'waiting_reply' || step.state === 'waiting_decision') {
            step.state = 'stopped'
            for (const attempt of step.attempts ?? []) {
              if (['running', 'waiting_reply', 'waiting_decision', 'queued'].includes(attempt.state)) {
                attempt.state = 'stopped'
              }
            }
          }
        }
        eventKind = 'stop'
        eventText = body.reason ?? '停止运行'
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
          attempt.state = 'completed'
          attempt.output = output
          dispatchReadySteps(steps, extraEvents)
          newState = deriveRunState(steps)
          if (newState === 'completed') endedAt = now
          eventKind = 'approve'
          eventText = body.reason ?? `批准步骤 ${step.stepId}`
        } else {
          const output = { decision: 'rejected', reason: body.reason ?? null, decidedAt: now }
          step.state = 'rejected'
          step.output = output
          attempt.state = 'rejected'
          attempt.output = output
          for (const other of steps) {
            if (other === step) continue
            if (other.state === 'running' || other.state === 'waiting_reply' || other.state === 'waiting_decision') {
              other.state = 'stopped'
              for (const otherAttempt of other.attempts ?? []) {
                if (['running', 'waiting_reply', 'waiting_decision', 'queued'].includes(otherAttempt.state)) {
                  otherAttempt.state = 'stopped'
                }
              }
            }
          }
          newState = 'stopped'
          endedAt = now
          eventKind = 'reject'
          eventText = body.reason ?? `退回步骤 ${step.stepId}`
        }
      }

      const newRevision = Number(row.revision) + 1
      const error = action === 'reject' ? body.reason ?? 'rejected' : row.error
      this.db
        .prepare(
          `UPDATE studio_workflow_runs
           SET state = ?, revision = ?, steps_json = ?, error = ?, updated_at = ?, ended_at = ?
           WHERE id = ? AND revision = ?`,
        )
        .run(newState, newRevision, JSON.stringify(steps), error, now, endedAt, runId, row.revision)
      appendRunEvent(
        this.db,
        runId,
        newRevision,
        eventKind,
        eventText,
        now,
        eventStepId,
        eventAttemptId,
      )
      for (const extra of extraEvents) {
        appendRunEvent(
          this.db,
          runId,
          newRevision,
          extra.kind,
          extra.text,
          now,
          extra.stepId ?? null,
          extra.attemptId ?? null,
        )
      }
      return {
        result: { runId, revision: newRevision, state: newState },
        conversationId: row.conversation_id,
      }
    })
    this.emitRunUpdated(runId, outcome.result.revision, outcome.result.state, outcome.conversationId)
    return outcome.result
  }

  // ---- automations --------------------------------------------------------

  private requireAutomationRow(automationId: string): AutomationRow {
    const row = this.db.prepare('SELECT * FROM studio_automations WHERE id = ?').get(automationId) as
      | AutomationRow
      | undefined
    if (!row) throw notFound('定时任务', automationId)
    return row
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
      timeZone: string
      enabled: boolean
      precheck: PrecheckConfig | null
      timeout: number
      reuse: boolean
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
    let precheck: PrecheckConfig | null = null
    if (input.precheck) {
      precheck = {
        ...(input.precheck.command ? { command: input.precheck.command } : {}),
        ...(input.precheck.timeout !== undefined ? { timeout: input.precheck.timeout } : {}),
      }
    }
    return {
      name: input.name,
      owner: { kind: input.owner.kind, id: input.owner.id, version: Number(input.owner.version) },
      spaceId: input.spaceId,
      projectIds,
      instruction: input.instruction,
      schedule: input.schedule,
      at: input.at,
      weekday,
      timeZone: input.timeZone,
      enabled: input.enabled,
      precheck,
      timeout,
      reuse: input.reuse,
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
      at: body.at,
      weekday: body.weekday ?? null,
      timeZone: body.timeZone,
      enabled: body.enabled ?? true,
      precheck,
      timeout: body.timeout ?? precheck?.timeout ?? 60,
      reuse: body.reuse ?? false,
    })
    const now = nowIso()
    const next = computeNextRunAt(normalized, new Date())
    const id = makeId('AU')
    this.db
      .prepare(
        `INSERT INTO studio_automations(
          id, name, owner_json, space_id, project_ids_json, instruction, schedule, at_time, weekday,
          time_zone, enabled, precheck_json, timeout_sec, reuse, version, next_run_at, last_run_at,
          created_at, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 1, ?, NULL, ?, ?)`,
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
        normalized.timeZone,
        normalized.enabled ? 1 : 0,
        normalized.precheck === null ? null : JSON.stringify(normalized.precheck),
        normalized.timeout,
        normalized.reuse ? 1 : 0,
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
      timeZone: body.timeZone ?? row.time_zone,
      enabled: body.enabled ?? Boolean(row.enabled),
      precheck: body.precheck !== undefined ? body.precheck : existingPrecheck,
      timeout: body.timeout ?? body.precheck?.timeout ?? Number(row.timeout_sec),
      reuse: body.reuse ?? Boolean(row.reuse),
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
               schedule = ?, at_time = ?, weekday = ?, time_zone = ?, enabled = ?, precheck_json = ?,
               timeout_sec = ?, reuse = ?, version = ?, next_run_at = ?, updated_at = ?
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
          normalized.timeZone,
          normalized.enabled ? 1 : 0,
          normalized.precheck === null ? null : JSON.stringify(normalized.precheck),
          normalized.timeout,
          normalized.reuse ? 1 : 0,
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
    })
    return { item: mapAutomationItem(this.requireAutomationRow(automationId)) }
  }

  deleteAutomation(automationId: string, expectedVersion?: number): { removed: true; id: string } {
    const row = this.requireAutomationRow(automationId)
    if (expectedVersion !== undefined && Number(expectedVersion) !== Number(row.version)) {
      throw versionConflict('定时任务', automationId, Number(expectedVersion), Number(row.version))
    }
    this.db.prepare('DELETE FROM studio_automations WHERE id = ?').run(automationId)
    return { removed: true, id: automationId }
  }

  private automationDefFromRow(row: AutomationRow): NextRunInput {
    return {
      schedule: row.schedule,
      at: row.at_time,
      weekday: row.weekday === null ? null : Number(row.weekday),
      timeZone: row.time_zone,
      enabled: Boolean(row.enabled),
    }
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
        automation.instruction,
        JSON.stringify({
          automationId: automation.id,
          runId: input.runId,
          turnId: input.turnId,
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

  private executeAutomationInTx(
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
    },
  ): { run: AutomationRunDetail; created: boolean } {
    let state: string
    let precheckResult: PrecheckResult | null = null
    let conversationId: string | null = null
    let turnId: string | null = null
    let reused = false
    let error: string | null = null

    if (opts.dryRun) {
      state = 'previewed'
    } else {
      const precheck = parseJson<PrecheckConfig | null>(automation.precheck_json, null)
      if (precheck !== null) {
        const command = typeof precheck.command === 'string' ? precheck.command : ''
        const exitCode = /fail/i.test(command) ? 1 : 0
        precheckResult = { exitCode, timedOut: false, durationMs: 0 }
      }
      if (precheckResult && precheckResult.exitCode !== 0) {
        state = 'skipped_precheck'
        error = `precheck exited with code ${precheckResult.exitCode}`
      } else {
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
          turnId = makeId('TURN')
          this.appendAutomationItem(conversationId, automation, {
            runId: opts.runId,
            turnId,
            scheduledAt: opts.scheduledAt,
            nowIso: opts.clockIso,
          })
          this.db
            .prepare('UPDATE work_conversations SET updated_at = ? WHERE id = ?')
            .run(opts.clockIso, conversationId)
        } else {
          turnId = makeId('TURN')
          conversationId = this.createAutomationConversation(automation, {
            runId: opts.runId,
            turnId,
            scheduledAt: opts.scheduledAt,
            nowIso: opts.clockIso,
          })
          reused = false
        }
        state = 'completed'
      }
    }

    this.db
      .prepare(
        `INSERT INTO studio_automation_runs(
          id, automation_id, definition_version, trigger, scheduled_at, state, precheck_result_json,
          conversation_id, turn_id, reused, error, owner_json, project_ids_json, space_id,
          started_at, ended_at, created_at, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        opts.runId,
        automation.id,
        Number(automation.version),
        opts.trigger,
        opts.scheduledAt,
        state,
        precheckResult === null ? null : JSON.stringify(precheckResult),
        conversationId,
        turnId,
        reused ? 1 : 0,
        error,
        automation.owner_json,
        automation.project_ids_json,
        automation.space_id,
        opts.clockIso,
        opts.clockIso,
        opts.clockIso,
        opts.clockIso,
      )
    if (!opts.dryRun) {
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
    return { run: mapAutomationRunRow(this.requireAutomationRunRow(opts.runId)), created: true }
  }

  runAutomation(
    automationId: string,
    body: z.infer<typeof automationRunSchema>,
  ): AutomationRunDetail {
    const automation = this.requireAutomationRow(automationId)
    if (Number(body.expectedVersion) !== Number(automation.version)) {
      throw versionConflict('定时任务', automationId, Number(body.expectedVersion), Number(automation.version))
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
    const dryRun = body.dryRun !== false
    let scheduledAt = clockIso
    let existing = this.findAutomationRunBySchedule(automationId, scheduledAt)
    if (existing) {
      const canDedupe = dryRun
        ? existing.state === 'previewed'
        : existing.state !== 'previewed' && body.now !== undefined
      if (!canDedupe) {
        // Never let previews and formal runs share a slot; manual triggers without an
        // explicit clock also advance past same-millisecond collisions.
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
      return mapAutomationRunRow(existing)
    }
    const outcome = this.db.transaction(() =>
      this.executeAutomationInTx(automation, {
        runId: makeId('AR'),
        trigger: 'manual',
        scheduledAt,
        dryRun,
        ...(previousRow ? { previousRow } : {}),
        clock,
        clockIso,
        updateNextRunAt: false,
      }),
    )
    this.emitRunUpdated(outcome.run.runId, 1, outcome.run.state, outcome.run.conversationId, {
      automationId,
    })
    return outcome.run
  }

  listAutomationRuns(
    automationId: string,
    query: z.infer<typeof listQuerySchema>,
  ): { items: AutomationRunDetail[]; nextCursor: string | null } {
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
    return { items: items.map(mapAutomationRunRow), nextCursor }
  }

  getAutomationRun(automationId: string, runId: string): AutomationRunDetail {
    this.requireAutomationRow(automationId)
    const row = this.requireAutomationRunRow(runId)
    if (row.automation_id !== automationId) throw notFound('定时任务运行', runId)
    return mapAutomationRunRow(row)
  }

  tick(now: Date | string = new Date()): { processed: number; runs: AutomationRunDetail[] } {
    const nowDate = now instanceof Date ? now : new Date(now)
    const nowIsoValue = nowDate.toISOString()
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
      const outcome = this.db.transaction(() => {
        const current = this.db.prepare('SELECT * FROM studio_automations WHERE id = ?').get(due.id) as
          | AutomationRow
          | undefined
        if (!current || !Boolean(current.enabled) || current.next_run_at !== dueAt) {
          return null
        }
        const existing = this.findAutomationRunBySchedule(current.id, dueAt)
        if (existing) {
          const fromDate = new Date(Math.max(nowDate.getTime(), Date.parse(dueAt) || nowDate.getTime()))
          const next = computeNextRunAt(this.automationDefFromRow(current), fromDate)
          this.db
            .prepare(
              `UPDATE studio_automations
               SET next_run_at = ?, last_run_at = COALESCE(last_run_at, ?), updated_at = ?
               WHERE id = ?`,
            )
            .run(next, nowIsoValue, nowIsoValue, current.id)
          return { run: mapAutomationRunRow(existing), created: false, conversationId: existing.conversation_id }
        }
        const result = this.executeAutomationInTx(current, {
          runId: makeId('AR'),
          trigger: 'scheduled',
          scheduledAt: dueAt,
          dryRun: false,
          clock: nowDate,
          clockIso: nowIsoValue,
          updateNextRunAt: true,
        })
        return { ...result, conversationId: result.run.conversationId }
      })
      if (!outcome) continue
      if (outcome.created) {
        this.emitRunUpdated(outcome.run.runId, 1, outcome.run.state, outcome.conversationId, {
          automationId: outcome.run.automationId,
        })
      }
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
  options: { tickIntervalMs?: number } = {},
): StudioWorkflowService {
  ensureStudioWorkflowSchema(services.db)
  const service = new StudioWorkflowService({ db: services.db, events: services.events })

  if (options.tickIntervalMs && options.tickIntervalMs > 0) {
    const timer = setInterval(() => {
      try {
        service.tick(new Date())
      } catch {
        // Ticker failures must never crash the control plane.
      }
    }, options.tickIntervalMs)
    timer.unref?.()
    app.addHook('onClose', async () => {
      clearInterval(timer)
    })
  }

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
    return ok(service.listWorkflowRuns(wid, query))
  })

  app.get(`${prefix}/studio/workflows/:wid/runs/:rid`, async (request) => {
    const { wid, rid } = request.params as { wid: string; rid: string }
    return ok(service.getWorkflowRun(wid, rid))
  })

  // 4. Workflow run detail / events.
  app.get(`${prefix}/studio/workflow-runs/:rid`, async (request) => {
    const { rid } = request.params as { rid: string }
    return ok(service.getRun(rid))
  })

  app.get(`${prefix}/studio/workflow-runs/:rid/events`, async (request) => {
    const { rid } = request.params as { rid: string }
    const query = parseWith(eventsQuerySchema, request.query ?? {})
    return ok(service.listRunEvents(rid, query))
  })

  // 5. Workflow run actions.
  app.post(`${prefix}/studio/workflow-runs/:rid/actions`, async (request, reply) => {
    const { rid } = request.params as { rid: string }
    return withStudioIdempotency(request, reply, services.db, 200, () => {
      const body = parseWith(runActionSchema, request.body)
      return service.applyRunAction(rid, body)
    })
  })

  // 6. Automations CRUD.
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
    return ok(service.listAutomationRuns(automationId, query))
  })

  app.get(`${prefix}/studio/automations/:automationId/runs/:runId`, async (request) => {
    const { automationId, runId } = request.params as { automationId: string; runId: string }
    return ok(service.getAutomationRun(automationId, runId))
  })

  return service
}
