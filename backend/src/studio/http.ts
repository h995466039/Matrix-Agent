import type { FastifyReply, FastifyRequest } from 'fastify'
import type { RelayDatabase } from '../db.js'
import { ApiError } from '../errors.js'
import { nowIso, sha256 } from '../util.js'
import { ok } from '../routes/helpers.js'

const ACTOR = 'local'

export function requireStudioIdempotencyKey(request: FastifyRequest): string {
  const raw = request.headers['idempotency-key']
  const value = Array.isArray(raw) ? raw[0]?.trim() : raw?.trim()
  if (!value || !/^[\x21-\x7e]{1,128}$/.test(value)) {
    throw new ApiError(
      400,
      'VALIDATION_ERROR',
      'Studio 写请求必须携带 1–128 个可见 ASCII 字符的 Idempotency-Key 请求头。',
      'Studio write requests require a 1–128 visible ASCII Idempotency-Key header.',
    )
  }
  return value
}

export async function withStudioIdempotency<T>(
  request: FastifyRequest,
  reply: FastifyReply,
  db: RelayDatabase,
  statusCode: number | ((data: T) => number),
  execute: () => Promise<T> | T,
): Promise<FastifyReply> {
  const key = requireStudioIdempotencyKey(request)
  const method = request.method.toUpperCase()
  const path = request.url.split('?')[0] ?? request.url
  const digest = sha256(JSON.stringify(request.body ?? null))
  const existing = db
    .prepare(
      `SELECT request_digest, status, response_json FROM studio_requests
       WHERE actor = ? AND method = ? AND path = ? AND key = ?`,
    )
    .get(ACTOR, method, path, key) as
    | { request_digest: string; status: number; response_json: string }
    | undefined
  if (existing) {
    if (existing.request_digest !== digest) {
      throw new ApiError(
        409,
        'IDEMPOTENCY_KEY_REUSED',
        '同一个 Idempotency-Key 不能用于不同的请求体。',
        'The same Idempotency-Key cannot be reused with a different payload.',
        { key },
      )
    }
    return reply
      .code(Number(existing.status))
      .type('application/json; charset=utf-8')
      .send(JSON.parse(existing.response_json) as unknown)
  }
  const data = await execute()
  const status = typeof statusCode === 'function' ? statusCode(data) : statusCode
  const envelope = ok(data)
  try {
    db.prepare(
      `INSERT INTO studio_requests(actor, method, path, key, request_digest, status, response_json, cid, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, NULL, ?)`,
    ).run(ACTOR, method, path, key, digest, status, JSON.stringify(envelope), nowIso())
  } catch (error) {
    const raced = db
      .prepare(
        `SELECT request_digest, status, response_json FROM studio_requests
         WHERE actor = ? AND method = ? AND path = ? AND key = ?`,
      )
      .get(ACTOR, method, path, key) as
      | { request_digest: string; status: number; response_json: string }
      | undefined
    if (raced && raced.request_digest === digest) {
      return reply
        .code(Number(raced.status))
        .type('application/json; charset=utf-8')
        .send(JSON.parse(raced.response_json) as unknown)
    }
    throw error
  }
  return reply.code(status).type('application/json; charset=utf-8').send(envelope)
}

export function requireStudioConversationRow(db: RelayDatabase, conversationId: string): { id: string; revision: number; state: string } {
  const row = db
    .prepare(
      `SELECT w.id, w.revision, w.state, s.cid AS studio_cid
       FROM work_conversations w LEFT JOIN studio_conversations s ON s.cid = w.id
       WHERE w.id = ?`,
    )
    .get(conversationId) as { id: string; revision: number; state: string; studio_cid: string | null } | undefined
  if (!row) {
    throw new ApiError(404, 'RESOURCE_NOT_FOUND', `会话 ${conversationId} 不存在。`, `Conversation ${conversationId} was not found.`, {
      id: conversationId,
    })
  }
  if (!row.studio_cid) {
    throw new ApiError(
      409,
      'CONVERSATION_MODE_MISMATCH',
      '该会话是旧版 V5 会话，不能通过 Studio 写接口操作。',
      'This is a legacy V5 conversation; Studio endpoints cannot operate on it.',
      { conversationId },
    )
  }
  return { id: row.id, revision: Number(row.revision), state: row.state }
}
