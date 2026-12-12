import type { FastifyInstance } from 'fastify'
import type { ZodType } from 'zod'
import type { RelayServices } from '../../routes/index.js'
import type { JsonObject } from '../types.js'
import { McpToolError } from '../types.js'
import { ApiError } from '../../errors.js'
import type { Harness } from '../../types.js'
import {
  booleanField,
  emptySchema,
  enumField,
  integerField,
  numberField,
  objectField,
  stringField,
  type JsonSchema,
} from '../schema.js'

export const HARNESSES = ['DSH', 'OPENCODE', 'PI'] as const
export const RUN_STATES = [
  'running',
  'waiting',
  'blocked',
  'paused',
  'passed',
  'failed',
  'canceled',
  'queued',
  'completed',
] as const
export const ARTIFACT_KINDS = [
  'patch',
  'test-report',
  'log',
  'contract',
  'capsule',
  'manifest',
  'handoff',
  'design',
] as const
export const MISSION_STATUSES = [
  'live',
  'watching',
  'blocked',
  'queued',
  'planned',
  'completed',
  'canceled',
] as const
export const AGENT_ACCENTS = ['amber', 'mint', 'sky', 'coral', 'violet'] as const
export const AGENT_ICONS = [
  'bot',
  'code',
  'shield',
  'cpu',
  'sparkles',
  'git-branch',
  'terminal',
  'layers',
] as const
export const RELATION_TYPES = ['hierarchy', 'authority', 'dependency', 'interface'] as const
export const MEMORY_KINDS = ['fact', 'decision', 'constraint', 'question', 'hypothesis', 'finding'] as const
export const MEMORY_STATES = ['open', 'confirmed', 'resolved', 'dismissed'] as const
export const INTERFACE_STATES = [
  'proposed',
  'aligned',
  'conflict',
  'frozen',
  'changed',
  'deprecated',
] as const


export function parseInput<T>(schema: ZodType<T>, input: unknown): T {
  const parsed = schema.safeParse(input)
  if (!parsed.success) {
    throw new McpToolError('VALIDATION_ERROR', 'Input validation failed.', {
      issues: parsed.error.issues,
    })
  }
  return parsed.data
}

export function requireString(args: JsonObject, key: string): string {
  const value = args[key]
  if (typeof value !== 'string' || !value.trim()) {
    throw new McpToolError('VALIDATION_ERROR', `${key} must be a non-empty string.`)
  }
  return value.trim()
}

export function optionalString(args: JsonObject, key: string): string | undefined {
  const value = args[key]
  if (value === undefined || value === null || value === '') return undefined
  if (typeof value !== 'string') {
    throw new McpToolError('VALIDATION_ERROR', `${key} must be a string.`)
  }
  return value.trim() || undefined
}

export function optionalBoolean(args: JsonObject, key: string): boolean | undefined {
  const value = args[key]
  if (value === undefined || value === null) return undefined
  if (typeof value !== 'boolean') {
    throw new McpToolError('VALIDATION_ERROR', `${key} must be a boolean.`)
  }
  return value
}

export function optionalInteger(args: JsonObject, key: string, fallback?: number): number | undefined {
  const value = args[key]
  if (value === undefined || value === null || value === '') return fallback
  const parsed = typeof value === 'number' ? value : Number(value)
  if (!Number.isFinite(parsed)) {
    throw new McpToolError('VALIDATION_ERROR', `${key} must be a number.`)
  }
  return Math.trunc(parsed)
}

export function optionalEnum<T extends string>(
  args: JsonObject,
  key: string,
  allowed: readonly T[],
): T | undefined {
  const value = args[key]
  if (value === undefined || value === null || value === '') return undefined
  if (typeof value !== 'string' || !allowed.includes(value as T)) {
    throw new McpToolError('VALIDATION_ERROR', `${key} must be one of: ${allowed.join(', ')}.`)
  }
  return value as T
}

export function objectArg(args: JsonObject, key: string): JsonObject | undefined {
  const value = args[key]
  if (value === undefined || value === null) return undefined
  if (typeof value !== 'object' || Array.isArray(value)) {
    throw new McpToolError('VALIDATION_ERROR', `${key} must be an object.`)
  }
  return value as JsonObject
}

export function bounded(value: unknown, maxBytes = 256 * 1024): unknown {
  const serialized = JSON.stringify(value)
  if (serialized === undefined) return value
  if (Buffer.byteLength(serialized) <= maxBytes) return value
  return {
    truncated: true,
    note: `Result exceeded ${maxBytes} bytes and was truncated. Narrow the query or use the REST API for the full payload.`,
    preview: serialized.slice(0, maxBytes),
  }
}

export function requireHarness(args: JsonObject, key = 'harness'): Harness {
  const value = requireString(args, key).toUpperCase()
  if (!HARNESSES.includes(value as Harness)) {
    throw new McpToolError('VALIDATION_ERROR', `${key} must be DSH, OPENCODE, or PI.`)
  }
  return value as Harness
}

export function messageOf(error: unknown): string {
  if (error instanceof ApiError) {
    const details = error.details === undefined ? '' : ` ${JSON.stringify(error.details)}`
    return `[${error.code}] ${error.message} (${error.messageEn})${details}`
  }
  if (error instanceof McpToolError) {
    const details = error.details === undefined ? '' : ` ${JSON.stringify(error.details)}`
    return `[${error.code}] ${error.message}${details}`
  }
  return error instanceof Error ? error.message : String(error)
}

export interface RelayToolContext {
  services: RelayServices
  app: FastifyInstance
  authToken: string
}


export const coordinatorSchema: JsonSchema = objectField(
  {
    enabled: booleanField('Enable coordinator decisions.'),
    mode: enumField(['rules', 'model'], 'Coordinator mode.'),
    autoAccept: booleanField('Automatically accept coordinator approvals.'),
    harness: enumField(HARNESSES, 'Engine used by a model-based coordinator.'),
    provider: stringField('Coordinator provider override.'),
    model: stringField('Coordinator model override.'),
    reasoningEffort: stringField('Coordinator reasoning effort override.'),
    instructions: stringField('Coordinator system instructions.'),
  },
  { description: 'Optional coordinator configuration snapshot.' },
)

export const harnessPatchSchema: JsonSchema = objectField(
  {
    harness: enumField(HARNESSES, 'Engine to patch.'),
    enabled: booleanField('Enable or disable this engine.'),
    mode: enumField(
      ['cli-stream', 'pty-supervisor', 'local-api'],
      'Adapter execution mode.',
    ),
    endpoint: stringField('CLI command or endpoint.'),
    provider: stringField('Provider override.'),
    defaultModel: stringField('Default model override.'),
    reasoningEffort: stringField('Reasoning effort override.'),
    maxConcurrency: integerField('Maximum parallel runs.'),
    stallTimeoutSec: integerField('Stall timeout in seconds.'),
    heartbeatSec: integerField('Heartbeat interval in seconds.'),
    capabilities: objectField(
      {
        structuredEvents: booleanField('Engine emits structured events.'),
        midRunInput: booleanField('Engine supports mid-run guidance.'),
        pause: booleanField('Engine supports pause.'),
        resume: booleanField('Engine supports resume.'),
        approval: booleanField('Engine supports approval interception.'),
        usage: booleanField('Engine reports usage.'),
      },
      { description: 'Requested capability flags; hard ceilings are still applied.' },
    ),
    notes: stringField('Operator notes (Chinese).'),
    notesEn: stringField('Operator notes (English).'),
  },
  { required: ['harness'] },
)
