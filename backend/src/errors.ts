import type { FastifyReply } from 'fastify'
import type { ApiFailure } from './types.js'

export type ErrorCode =
  | 'VALIDATION_ERROR'
  | 'RESOURCE_NOT_FOUND'
  | 'RESOURCE_IN_USE'
  | 'WRITER_LOCK_CONFLICT'
  | 'APPROVAL_ALREADY_RESOLVED'
  | 'APPROVAL_ALREADY_PENDING'
  | 'INVALID_STATE_TRANSITION'
  | 'TURN_CONFLICT'
  | 'PROJECT_TAKEN_OVER'
  | 'REVIEW_NOT_APPLICABLE'
  | 'REVIEW_NOT_READY'
  | 'REVIEW_ALREADY_RUNNING'
  | 'REVIEWER_NOT_HETEROGENEOUS'
  | 'NO_HETEROGENEOUS_REVIEWER'
  | 'ACTION_NOT_AVAILABLE'
  | 'ACTION_NOT_READY'
  | 'SPACE_EMPTY'
  | 'ANALYSIS_NOT_READY'
  | 'PLAN_NOT_READY'
  | 'PLAN_NOT_ALIGNED'
  | 'PLAN_DEPENDENCIES_INVALID'
  | 'PLAN_CONTRACTS_INVALID'
  | 'CONTRACT_REQUIRED'
  | 'RELATION_PERSIST_FAILED'
  | 'HARNESS_NOT_ALLOWED'
  | 'NOT_A_GIT_REPO'
  | 'CAPABILITY_UNSUPPORTED'
  | 'EVIDENCE_NOT_READY'
  | 'ENGINE_CONFIG_ERROR'
  | 'COORDINATOR_BLOCKED'
  | 'COORDINATOR_FAILED'
  | 'COORDINATOR_UNAVAILABLE'
  | 'RECIPIENT_AMBIGUOUS'
  | 'AGENT_DISABLED'
  | 'HARNESS_UNAVAILABLE'
  | 'PATH_NOT_ALLOWED'
  | 'ARTIFACT_NOT_READABLE'
  | 'IDEMPOTENCY_IN_PROGRESS'
  | 'IDEMPOTENCY_KEY_REUSED'
  | 'VERSION_CONFLICT'
  | 'INPUT_NOT_EDITABLE'
  | 'CONVERSATION_READ_ONLY'
  | 'RECOVERY_NOT_REVIEWABLE'
  | 'REPLAY_UNAVAILABLE'
  | 'REPLAY_CURSOR_OUT_OF_RANGE'
  | 'REPLAY_SNAPSHOT_INVALID'
  | 'ATTACHMENT_INVALID'
  | 'STUDIO_PROTOCOL_REQUIRED'
  | 'CONVERSATION_MODE_MISMATCH'
  | 'STUDIO_FEATURE_DISABLED'
  | 'TARGET_CHANGED'
  | 'TARGET_SCOPE_MISMATCH'
  | 'ROUTE_UNSUPPORTED'
  | 'EVIDENCE_ONLY_UNSUPPORTED'
  | 'GENERATION_BUSY'
  | 'GENERATION_STALE'
  | 'CLIENT_ID_CONFLICT'
  | 'STEER_CONTEXT_MISMATCH'
  | 'ATTEMPT_STALE'
  | 'STALE_REFERENCE'
  | 'CONTEXT_LIMIT'
  | 'SCOPE_UNENFORCEABLE'
  | 'SKILL_CHANGED'
  | 'SKILL_KEY_CONFLICT'
  | 'MCP_TOOL_FORBIDDEN'
  | 'MCP_CREDENTIAL_MISSING'
  | 'MCP_UNREACHABLE'
  | 'MODEL_UNAVAILABLE'
  | 'EVIDENCE_EXPIRED'
  | 'RETRY_LATER'
  | 'REQUEST_TOO_LARGE'
  | 'SERVICE_SHUTTING_DOWN'
  | 'UNAUTHORIZED'
  | 'FORBIDDEN'
  | 'AGENT_SESSION_NOT_RUNNING'
  | 'COLLAB_LOOP_GUARD'
  | 'COLLAB_RATE_LIMITED'
  | 'ELEMENT_REF_STALE'
  | 'BROWSER_PROFILE_IN_USE'
  | 'BROWSER_RUNTIME_UNAVAILABLE'
  | 'INTERNAL_ERROR'

export class ApiError extends Error {
  readonly code: ErrorCode
  readonly statusCode: number
  readonly messageEn: string
  readonly details?: unknown

  constructor(
    statusCode: number,
    code: ErrorCode,
    message: string,
    messageEn: string,
    details?: unknown,
  ) {
    super(message)
    this.name = 'ApiError'
    this.statusCode = statusCode
    this.code = code
    this.messageEn = messageEn
    this.details = details
  }
}

export function notFound(kind: string, id: string): ApiError {
  return new ApiError(
    404,
    'RESOURCE_NOT_FOUND',
    `${kind} ${id} 不存在。`,
    `${kind} ${id} was not found.`,
    { id },
  )
}

export function invalidState(message: string, messageEn: string, details?: unknown): ApiError {
  return new ApiError(422, 'INVALID_STATE_TRANSITION', message, messageEn, details)
}

export function capabilityUnsupported(
  message: string,
  messageEn: string,
  details?: unknown,
): ApiError {
  return new ApiError(422, 'CAPABILITY_UNSUPPORTED', message, messageEn, details)
}

export function errorEnvelope(error: ApiError): ApiFailure {
  return {
    ok: false,
    error: {
      code: error.code,
      message: error.message,
      messageEn: error.messageEn,
      ...(error.details === undefined ? {} : { details: error.details }),
    },
    serverTime: new Date().toISOString(),
  }
}

export function sendError(reply: FastifyReply, error: ApiError): FastifyReply {
  return reply.code(error.statusCode).type('application/json; charset=utf-8').send(errorEnvelope(error))
}
