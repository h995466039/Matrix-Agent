import { ApiClientError, getAuthToken, newClientKey } from '../api'
import type { AttachmentRecord } from '../types'
import type { DraftAttachment } from './types'

/**
 * Attachment UI/upload helpers. Selection is validated locally, then files are
 * uploaded to the real /attachments endpoint when a conversation exists. The
 * backend remains authoritative for MIME/type/size/content limits.
 */
export const MAX_ATTACHMENT_BYTES = 10 * 1024 * 1024
export const MAX_ATTACHMENT_COUNT = 20
export const MAX_INLINE_TEXT_ATTACHMENT_BYTES = 128 * 1024
export const MAX_INLINE_TEXT_TOTAL_BYTES = 256 * 1024

const API_BASE = (import.meta.env.VITE_API_BASE ?? '/api/v1').replace(/\/+$/, '')

const TEXT_EXTENSIONS = new Set([
  '.txt', '.text', '.md', '.markdown', '.json', '.jsonl', '.csv', '.tsv', '.xml',
  '.yaml', '.yml', '.toml', '.ini', '.cfg', '.conf', '.log',
  '.py', '.pyi', '.js', '.jsx', '.mjs', '.cjs', '.ts', '.tsx', '.css', '.scss', '.less',
  '.html', '.htm', '.vue', '.svelte', '.java', '.kt', '.kts', '.scala', '.groovy',
  '.go', '.rs', '.c', '.h', '.cc', '.cpp', '.cxx', '.hpp', '.hh', '.cs', '.fs', '.fsx',
  '.vb', '.php', '.rb', '.swift', '.m', '.mm', '.r', '.lua', '.pl', '.pm',
  '.sh', '.bash', '.zsh', '.fish', '.ps1', '.sql', '.graphql', '.gql', '.proto',
])

const IMAGE_EXTENSIONS: Record<string, string> = {
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.webp': 'image/webp',
}

const EXECUTABLE_EXTENSIONS = new Set([
  '.exe', '.dll', '.com', '.msi', '.scr', '.sys', '.drv', '.ocx', '.cpl',
  '.bin', '.class', '.jar', '.wasm', '.so', '.dylib', '.o', '.obj', '.lib', '.a',
  '.bat', '.cmd', '.vbs', '.jse', '.wsf', '.wsh', '.hta', '.apk', '.app', '.dmg',
  '.iso', '.img', '.zip', '.7z', '.rar', '.tar', '.gz', '.tgz', '.bz2', '.xz',
])

export type AttachmentKind = 'text' | 'image'
export type AttachmentUploadState = 'local' | 'uploading' | 'uploaded' | 'error'

export interface StudioDraftAttachment extends DraftAttachment {
  idempotencyKey?: string
  serverId?: string
  uploadConversationId?: string
  uploadKind?: AttachmentKind
  state?: AttachmentUploadState | string
  error?: string
}

export interface AttachmentValidationIssue {
  name: string
  reason: string
}

export interface SelectAttachmentResult {
  attachments: StudioDraftAttachment[]
  issues: AttachmentValidationIssue[]
  acceptedCount: number
}

const pendingFiles = new Map<string, File>()

function extensionOf(filename: string): string {
  const match = /\.[^./\\]+$/.exec(filename.trim().toLowerCase())
  return match?.[0] ?? ''
}

function mappedTextMime(filename: string): string | null {
  const ext = extensionOf(filename)
  if (!TEXT_EXTENSIONS.has(ext)) return null
  if (ext === '.json' || ext === '.jsonl') return 'application/json'
  if (ext === '.md' || ext === '.markdown') return 'text/markdown'
  // Code files are uploaded as UTF-8 plain text; backend also verifies bytes.
  return 'text/plain'
}

export function formatAttachmentSize(bytes: number | undefined): string {
  if (bytes == null || !Number.isFinite(bytes)) return ''
  if (bytes < 1024) return `${bytes} B`
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KiB`
  return `${(bytes / (1024 * 1024)).toFixed(1)} MiB`
}

export function isExecutableAttachmentName(filename: string): boolean {
  return EXECUTABLE_EXTENSIONS.has(extensionOf(filename))
}

export function attachmentCloudNotice(textOnly: boolean, targetName: string): string {
  if (textOnly) {
    return `文本/代码附件将在发送时上传到本地 Relay，并作为用户提供的数据随消息发送到云端模型${targetName ? `（${targetName}）` : ''}；请勿放入密钥、令牌等敏感信息。`
  }
  return '附件将在发送时上传到本地 Relay；仅当前目标支持的附件类型会随消息提交。'
}

export function attachmentStateLabel(attachment: StudioDraftAttachment): string {
  if (attachment.state === 'uploading') return '上传中'
  if (attachment.state === 'uploaded' || attachment.state === 'ready') return '已上传'
  if (attachment.state === 'error') return '上传失败'
  return '待上传'
}

function makeIdempotencyKey(): string {
  return newClientKey('att-upload')
}

export function restoreDraftAttachment(value: unknown): StudioDraftAttachment | null {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null
  const record = value as Record<string, unknown>
  if (typeof record.id !== 'string' || !record.id || typeof record.name !== 'string' || !record.name) {
    return null
  }
  const attachment: StudioDraftAttachment = {
    id: record.id,
    name: record.name,
    idempotencyKey:
      typeof record.idempotencyKey === 'string' && record.idempotencyKey
        ? record.idempotencyKey
        : makeIdempotencyKey(),
  }
  if (typeof record.size === 'number' && Number.isFinite(record.size)) attachment.size = record.size
  if (typeof record.mime === 'string' && record.mime) attachment.mime = record.mime
  if (typeof record.state === 'string' && record.state) attachment.state = record.state
  if (typeof record.serverId === 'string' && record.serverId) attachment.serverId = record.serverId
  if (typeof record.uploadConversationId === 'string' && record.uploadConversationId) {
    attachment.uploadConversationId = record.uploadConversationId
  }
  if (record.uploadKind === 'text' || record.uploadKind === 'image') {
    attachment.uploadKind = record.uploadKind
  } else if (typeof record.mime === 'string') {
    attachment.uploadKind = record.mime.startsWith('image/') ? 'image' : 'text'
  }
  if (typeof record.error === 'string' && record.error) attachment.error = record.error
  return attachment
}

export function selectAttachmentFiles(input: {
  files: File[]
  existing: StudioDraftAttachment[]
  textOnly: boolean
  maxCount?: number
}): SelectAttachmentResult {
  const { files, existing, textOnly } = input
  const maxCount = Math.max(1, input.maxCount ?? MAX_ATTACHMENT_COUNT)
  const issues: AttachmentValidationIssue[] = []
  const accepted: StudioDraftAttachment[] = []
  let count = existing.length
  let totalTextBytes = existing
    .filter((attachment) => attachment.uploadKind !== 'image')
    .reduce((sum, attachment) => sum + (attachment.size ?? 0), 0)

  for (const file of files) {
    if (count >= maxCount) {
      issues.push({ name: file.name, reason: `最多只能添加 ${maxCount} 个附件。` })
      continue
    }
    const ext = extensionOf(file.name)
    if (isExecutableAttachmentName(file.name) || /msdownload|x-msdos-program|x-executable/.test(file.type)) {
      issues.push({ name: file.name, reason: '不支持可执行或二进制文件（包括 .exe）。' })
      continue
    }
    const imageMime = IMAGE_EXTENSIONS[ext]
    let kind: AttachmentKind | null = null
    let mime: string | null = null
    if (imageMime) {
      kind = 'image'
      mime = imageMime
    } else {
      const textMime = mappedTextMime(file.name)
      if (textMime) {
        kind = 'text'
        mime = textMime
      }
    }
    if (!kind || !mime) {
      issues.push({ name: file.name, reason: '仅支持常见纯文本/代码文件（如 .txt/.md/.json/.py/.ts）或受支持的图片。' })
      continue
    }
    if (textOnly && kind === 'image') {
      issues.push({ name: file.name, reason: '当前文本模型不支持图片附件，仅支持小型纯文本/代码附件。' })
      continue
    }
    if (file.size <= 0) {
      issues.push({ name: file.name, reason: '文件内容为空。' })
      continue
    }
    if (file.size > MAX_ATTACHMENT_BYTES) {
      issues.push({ name: file.name, reason: `文件超过 ${formatAttachmentSize(MAX_ATTACHMENT_BYTES)} 上限。` })
      continue
    }
    if (kind === 'text') {
      if (textOnly && file.size > MAX_INLINE_TEXT_ATTACHMENT_BYTES) {
        issues.push({
          name: file.name,
          reason: `文本附件超过单文件 ${formatAttachmentSize(MAX_INLINE_TEXT_ATTACHMENT_BYTES)} 上限。`,
        })
        continue
      }
      if (totalTextBytes + file.size > MAX_INLINE_TEXT_TOTAL_BYTES) {
        issues.push({
          name: file.name,
          reason: `文本附件总大小超过 ${formatAttachmentSize(MAX_INLINE_TEXT_TOTAL_BYTES)} 上限。`,
        })
        continue
      }
      totalTextBytes += file.size
    }
    const id = newClientKey('att')
    pendingFiles.set(id, file)
    accepted.push({
      id,
      name: file.name,
      size: file.size,
      mime,
      state: 'local',
      uploadKind: kind,
      idempotencyKey: makeIdempotencyKey(),
    })
    count += 1
  }
  return {
    attachments: [...existing, ...accepted],
    issues,
    acceptedCount: accepted.length,
  }
}

export function forgetDraftAttachment(id: string): void {
  pendingFiles.delete(id)
}

function ensureIdempotencyKey(attachment: StudioDraftAttachment): string {
  if (!attachment.idempotencyKey) attachment.idempotencyKey = makeIdempotencyKey()
  return attachment.idempotencyKey
}

function errorFromResponse(status: number, payload: unknown): ApiClientError {
  const record = payload && typeof payload === 'object' ? (payload as Record<string, unknown>) : {}
  const error =
    record.error && typeof record.error === 'object'
      ? (record.error as Record<string, unknown>)
      : {}
  const message = typeof error.message === 'string' && error.message ? error.message : `附件上传失败（HTTP ${status}）。`
  return new ApiClientError(status, {
    code: typeof error.code === 'string' && error.code ? error.code : 'ATTACHMENT_INVALID',
    message,
    messageEn:
      typeof error.messageEn === 'string' && error.messageEn
        ? error.messageEn
        : 'Attachment upload failed.',
    ...(error.details !== undefined ? { details: error.details } : {}),
  })
}

async function uploadAttachmentFile(input: {
  conversationId: string
  attachment: StudioDraftAttachment
  file: File
}): Promise<AttachmentRecord> {
  const { conversationId, attachment, file } = input
  const token = getAuthToken()
  const form = new FormData()
  form.append('conversationId', conversationId)
  // Browsers often leave File.type empty for source-code extensions; send the
  // normalized MIME that matched the backend allowlist.
  const mime = attachment.mime || file.type || 'application/octet-stream'
  const uploadBlob = file.type === mime ? file : new Blob([file], { type: mime })
  form.append('file', uploadBlob, attachment.name)
  let response: Response
  try {
    response = await fetch(`${API_BASE}/attachments`, {
      method: 'POST',
      headers: {
        Accept: 'application/json',
        'Idempotency-Key': ensureIdempotencyKey(attachment),
        ...(token ? { Authorization: `Bearer ${token}` } : {}),
      },
      body: form,
    })
  } catch (error) {
    const name = error && typeof error === 'object' && 'name' in error ? String(error.name) : ''
    throw new ApiClientError(0, {
      code: name === 'AbortError' || name === 'TimeoutError' ? 'REQUEST_TIMEOUT' : 'NETWORK_ERROR',
      message: '无法上传附件到本地 Relay，请检查连接后重试；草稿已保留。',
      messageEn: 'Unable to upload the attachment to the local Relay; the draft was kept.',
    })
  }
  let payload: unknown = null
  try {
    payload = await response.json()
  } catch {
    payload = null
  }
  if (!response.ok) throw errorFromResponse(response.status, payload)
  const data =
    payload && typeof payload === 'object' && 'data' in payload
      ? (payload as { data?: { attachment?: AttachmentRecord } }).data
      : undefined
  if (!data?.attachment?.id) {
    throw new ApiClientError(500, {
      code: 'ATTACHMENT_INVALID',
      message: '附件上传响应缺少附件记录。',
      messageEn: 'Attachment upload response did not include an attachment record.',
    })
  }
  return data.attachment
}

export interface UploadDraftAttachmentsResult {
  attachments: StudioDraftAttachment[]
  attachmentIds: string[]
}

/**
 * Upload only attachments that are not already bound to this conversation.
 * Stable per-file idempotency keys plus persisted serverId/uploadConversationId
 * make retries safe and prevent duplicate uploads after a failed send.
 */
export async function uploadDraftAttachments(input: {
  conversationId: string
  attachments: StudioDraftAttachment[]
  onProgress?: (next: StudioDraftAttachment[]) => void
}): Promise<UploadDraftAttachmentsResult> {
  const { conversationId, onProgress } = input
  const next = input.attachments.map((attachment) => ({ ...attachment }))
  const publish = () => onProgress?.(next.map((attachment) => ({ ...attachment })))
  for (let index = 0; index < next.length; index += 1) {
    const attachment = next[index]!
    if (
      attachment.serverId &&
      attachment.uploadConversationId === conversationId &&
      attachment.state !== 'error' &&
      attachment.state !== 'uploading'
    ) {
      continue
    }
    if (attachment.serverId && attachment.uploadConversationId !== conversationId) {
      // A local draft is normally bound to one conversation; never reuse an
      // attachment record from another conversation.
      attachment.serverId = undefined
      attachment.uploadConversationId = undefined
      attachment.idempotencyKey = makeIdempotencyKey()
    }
    const file = pendingFiles.get(attachment.id)
    if (!file) {
      attachment.state = 'error'
      attachment.error = '文件内容已不在当前页面内存中，请移除后重新选择该文件。'
      publish()
      throw new Error(attachment.error)
    }
    attachment.idempotencyKey = ensureIdempotencyKey(attachment)
    attachment.uploadConversationId = conversationId
    attachment.state = 'uploading'
    attachment.error = undefined
    publish()
    try {
      const record = await uploadAttachmentFile({ conversationId, attachment, file })
      attachment.serverId = record.id
      attachment.uploadConversationId = conversationId
      attachment.state = 'uploaded'
      attachment.mime = record.mime
      attachment.size = record.sizeBytes
      attachment.name = record.filename || attachment.name
      attachment.error = undefined
      pendingFiles.delete(attachment.id)
      publish()
    } catch (error) {
      attachment.state = 'error'
      attachment.error = error instanceof Error ? error.message : String(error)
      publish()
      throw error
    }
  }
  const attachmentIds = next
    .map((attachment) => attachment.serverId)
    .filter((id): id is string => typeof id === 'string' && id.length > 0)
  return { attachments: next, attachmentIds }
}
