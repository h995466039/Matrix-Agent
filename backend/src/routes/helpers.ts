import { promisify } from 'node:util'
import { gzip } from 'node:zlib'
import type { FastifyReply, FastifyRequest } from 'fastify'
import { z } from 'zod'
import type { ApiSuccess } from '../types.js'
import type { BroadcastEvent } from '../events.js'
import type { IdempotencyStore } from '../services.js'
import { ApiError } from '../errors.js'
import { nowIso } from '../util.js'

export const API_PREFIX = '/api/v1'

export function ok<T>(data: T): ApiSuccess<T> {
  return {
    ok: true,
    data,
    serverTime: nowIso(),
  }
}

const gzipAsync = promisify(gzip)

/**
 * Compress large JSON payloads when the caller advertises gzip. The shell and
 * task cockpit are the two responses that grow with history; smaller control
 * responses stay uncompressed to avoid per-request CPU overhead.
 */
export async function okCompressed<T>(
  request: FastifyRequest,
  reply: FastifyReply,
  data: T,
  minimumBytes = 32 * 1024,
) {
  const payload = ok(data)
  const serialized = JSON.stringify(payload)
  const acceptsGzip =
    typeof request.headers['accept-encoding'] === 'string' &&
    /\bgzip\b/i.test(request.headers['accept-encoding'])
  if (acceptsGzip && Buffer.byteLength(serialized) >= minimumBytes) {
    const compressed = await gzipAsync(Buffer.from(serialized))
    return reply
      .header('Content-Encoding', 'gzip')
      .header('Vary', 'Accept-Encoding')
      .type('application/json; charset=utf-8')
      .send(compressed)
  }
  return payload
}

export function parseWith<Output>(schema: z.ZodType<Output, z.ZodTypeDef, unknown>, input: unknown): Output {
  const parsed = schema.safeParse(input)
  if (!parsed.success) {
    throw new ApiError(
      400,
      'VALIDATION_ERROR',
      '请求参数校验失败。',
      'Request parameter validation failed.',
      { issues: parsed.error.issues },
    )
  }
  return parsed.data
}

export function parseOptionalEnum<T extends string>(
  schema: z.ZodEnum<[T, ...T[]]>,
  raw: unknown,
  field: string,
): T | undefined {
  if (raw === undefined || raw === null || raw === '') return undefined
  const parsed = schema.safeParse(raw)
  if (!parsed.success) {
    throw new ApiError(
      400,
      'VALIDATION_ERROR',
      `参数 ${field} 取值不合法。`,
      `Query parameter ${field} has an invalid value.`,
      { field, value: raw },
    )
  }
  return parsed.data
}

export async function withIdempotency<T>(
  request: FastifyRequest,
  reply: FastifyReply,
  store: IdempotencyStore,
  statusCode: number,
  execute: () => Promise<T> | T,
): Promise<FastifyReply> {
  const rawKey = request.headers['idempotency-key']
  const key = Array.isArray(rawKey) ? rawKey[0]?.trim() : rawKey?.trim()
  if (!key) {
    const data = await execute()
    return reply.code(statusCode).type('application/json; charset=utf-8').send(ok(data))
  }
  const routePath = request.url.split('?')[0] ?? request.url
  const began = store.begin(request.method, routePath, key, request.body ?? null)
  if (began.hit) {
    return reply.code(began.statusCode).type('application/json; charset=utf-8').send(began.body)
  }
  try {
    const data = await execute()
    const envelope = ok(data)
    store.complete(request.method, routePath, key, statusCode, envelope)
    return reply.code(statusCode).type('application/json; charset=utf-8').send(envelope)
  } catch (error) {
    store.abort(request.method, routePath, key)
    throw error
  }
}

export function writeSseFrame(reply: FastifyReply, id: number, event: string, data: unknown): void {
  reply.raw.write(`id: ${id}\nevent: ${event}\ndata: ${JSON.stringify(data)}\n\n`)
}

export function matchesSseScope(
  event: BroadcastEvent,
  missionId?: string,
  runId?: string,
  conversationId?: string,
): boolean {
  if (runId && event.runId !== runId) return false
  if (missionId && event.missionId !== missionId) return false
  if (conversationId && event.conversationId !== conversationId) return false
  return true
}
