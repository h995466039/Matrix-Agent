import type { FastifyInstance } from 'fastify'
import { ok, withIdempotency } from './helpers.js'
import type { RelayServices } from './types.js'
import { ApiError } from '../errors.js'
import { sha256 } from '../util.js'
import { assertAttachmentUploadAllowed } from '../studio/attachments.js'

interface MultipartPart {
  name: string
  filename?: string
  contentType?: string
  value: string
  bytes: Buffer
}

function parseMultipart(contentType: string, buffer: Buffer): { fields: Map<string, string>; files: MultipartPart[] } {
  const match = /boundary=(?:"([^"]+)"|([^;]+))/i.exec(contentType)
  const boundary = (match?.[1] ?? match?.[2] ?? '').trim()
  if (!boundary) {
    throw new ApiError(400, 'VALIDATION_ERROR', 'multipart/form-data 缺少 boundary。', 'multipart/form-data boundary is missing.')
  }
  const raw = buffer.toString('latin1')
  const chunks = raw.split(`--${boundary}`)
  const fields = new Map<string, string>()
  const files: MultipartPart[] = []
  for (const chunk of chunks) {
    if (!chunk || chunk.startsWith('--')) continue
    let part = chunk
    if (part.startsWith('\r\n')) part = part.slice(2)
    const headerEnd = part.indexOf('\r\n\r\n')
    if (headerEnd < 0) continue
    const headerText = part.slice(0, headerEnd)
    let bodyText = part.slice(headerEnd + 4)
    if (bodyText.endsWith('\r\n')) bodyText = bodyText.slice(0, -2)
    const headers = new Map<string, string>()
    for (const line of headerText.split('\r\n')) {
      const colon = line.indexOf(':')
      if (colon > 0) headers.set(line.slice(0, colon).trim().toLowerCase(), line.slice(colon + 1).trim())
    }
    const disposition = headers.get('content-disposition') ?? ''
    const name = /name="([^"]*)"/i.exec(disposition)?.[1] ?? ''
    if (!name) continue
    const filename = /filename="([^"]*)"/i.exec(disposition)?.[1]
    if (filename !== undefined) {
      files.push({
        name,
        filename,
        contentType: headers.get('content-type'),
        value: '',
        bytes: Buffer.from(bodyText, 'latin1'),
      })
    } else {
      fields.set(name, bodyText)
    }
  }
  return { fields, files }
}

const safeInlineMimes = new Set(['text/plain', 'text/markdown', 'image/png', 'image/jpeg', 'image/webp'])

export function registerAttachmentRoutes(
  app: FastifyInstance,
  services: RelayServices,
  prefix: string,
): void {
  const service = services.conversations

  app.post(`${prefix}/attachments`, async (request, reply) => {
    const rawKey = request.headers['idempotency-key']
    const key = Array.isArray(rawKey) ? rawKey[0] : rawKey
    if (!key || !key.trim()) {
      throw new ApiError(
        400,
        'VALIDATION_ERROR',
        '上传附件必须携带 Idempotency-Key 请求头。',
        'Uploading an attachment requires an Idempotency-Key header.',
      )
    }
    const contentType = String(request.headers['content-type'] ?? '')
    if (!contentType.toLowerCase().startsWith('multipart/form-data')) {
      throw new ApiError(
        400,
        'VALIDATION_ERROR',
        '上传附件必须使用 multipart/form-data。',
        'Attachment upload must use multipart/form-data.',
      )
    }
    if (!Buffer.isBuffer(request.body)) {
      throw new ApiError(400, 'VALIDATION_ERROR', '上传内容为空或格式无效。', 'Upload body is missing or invalid.')
    }
    const parsed = parseMultipart(contentType, request.body)
    const query = request.query as { conversationId?: string }
    const conversationId = (parsed.fields.get('conversationId') ?? query.conversationId ?? '').trim()
    if (!conversationId) {
      throw new ApiError(400, 'VALIDATION_ERROR', '上传附件必须指定 conversationId。', 'Attachment upload requires conversationId.')
    }
    const file = parsed.files.find((entry) => entry.name === 'file') ?? parsed.files[0]
    if (!file) {
      throw new ApiError(400, 'VALIDATION_ERROR', '未找到上传文件（字段名应为 file）。', 'No uploaded file found (field name should be file).')
    }
    // Fingerprint excludes the random multipart boundary by using stable fields + checksum.
    const fingerprint = {
      conversationId,
      filename: file.filename ?? 'attachment.bin',
      mime: (file.contentType ?? 'application/octet-stream').toLowerCase(),
      size: file.bytes.length,
      checksum: sha256(file.bytes),
    }
    const routePath = request.url.split('?')[0] ?? request.url
    const began = services.idempotency.begin(request.method, routePath, key.trim(), fingerprint)
    if (began.hit) {
      return reply.code(began.statusCode).type('application/json; charset=utf-8').send(began.body)
    }
    try {
      assertAttachmentUploadAllowed({
        filename: file.filename ?? 'attachment.bin',
        mime: file.contentType ?? 'application/octet-stream',
        bytes: file.bytes,
      })
      const attachment = service.createAttachment(conversationId, {
        filename: file.filename ?? 'attachment.bin',
        mime: file.contentType ?? 'application/octet-stream',
        bytes: file.bytes,
      })
      const envelope = ok({ attachment })
      services.idempotency.complete(request.method, routePath, key.trim(), 201, envelope)
      return reply.code(201).type('application/json; charset=utf-8').send(envelope)
    } catch (error) {
      services.idempotency.abort(request.method, routePath, key.trim())
      throw error
    }
  })

  app.get(`${prefix}/attachments/:attachmentId`, async (request) => {
    const { attachmentId } = request.params as { attachmentId: string }
    return ok({ attachment: service.getAttachment(attachmentId) })
  })

  app.get(`${prefix}/attachments/:attachmentId/content`, async (request, reply) => {
    const { attachmentId } = request.params as { attachmentId: string }
    const { attachment, bytes } = service.getAttachmentContent(attachmentId)
    const inline = safeInlineMimes.has(attachment.mime)
    const filename = attachment.filename.replace(/["\r\n]/g, '_')
    return reply
      .code(200)
      .header('Content-Type', attachment.mime === 'text/plain' || attachment.mime === 'text/markdown' ? `${attachment.mime}; charset=utf-8` : attachment.mime)
      .header('X-Content-Type-Options', 'nosniff')
      .header('Content-Disposition', `${inline ? 'inline' : 'attachment'}; filename="${filename}"`)
      .header('Cache-Control', 'private, no-store')
      .send(bytes)
  })

  app.delete(`${prefix}/attachments/:attachmentId`, async (request, reply) => {
    const { attachmentId } = request.params as { attachmentId: string }
    return withIdempotency(request, reply, services.idempotency, 200, () => ({
      attachment: service.deleteAttachment(attachmentId),
    }))
  })
}
