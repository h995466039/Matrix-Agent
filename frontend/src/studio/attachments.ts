import { ApiClientError, getAuthToken, newClientKey } from '../api'
import type { AttachmentRecord } from '../types'
import type { DraftAttachment } from './types'
import {
  attachmentCloudNotice as attachmentCloudNoticePolicy,
  attachmentStateLabel as attachmentStateLabelPolicy,
  formatAttachmentSize as formatAttachmentSizePolicy,
  isExecutableAttachmentName as isExecutableAttachmentNamePolicy,
  imageMimeForFile,
  normalizeImageMime,
  restoreDraftAttachment as restoreDraftAttachmentPolicy,
  selectAttachmentFiles as buildAttachmentSelection,
  MAX_ATTACHMENT_BYTES,
  MAX_ATTACHMENT_COUNT,
  MAX_INLINE_TEXT_ATTACHMENT_BYTES,
  MAX_INLINE_TEXT_TOTAL_BYTES,
  type AttachmentKind as AttachmentKindPolicy,
  type AttachmentUploadState as AttachmentUploadStatePolicy,
  type AttachmentValidationIssue as AttachmentValidationIssuePolicy,
  type ImageAttachmentPolicy,
  type SelectAttachmentResult as SelectAttachmentResultPolicy,
  type StudioDraftAttachment as StudioDraftAttachmentPolicy,
} from './conversation/attachmentPolicy'

/**
 * Attachment UI/upload helpers. Selection is validated locally, then files are
 * uploaded to the real /attachments endpoint when a conversation exists. The
 * backend remains authoritative for MIME/type/size/content limits.
 */
export {
  MAX_ATTACHMENT_BYTES,
  MAX_ATTACHMENT_COUNT,
  MAX_INLINE_TEXT_ATTACHMENT_BYTES,
  MAX_INLINE_TEXT_TOTAL_BYTES,
  formatAttachmentSizePolicy as formatAttachmentSize,
  isExecutableAttachmentNamePolicy as isExecutableAttachmentName,
  normalizeImageMime,
}
export type {
  ImageAttachmentPolicy,
}

export type AttachmentKind = AttachmentKindPolicy
export type AttachmentUploadState = AttachmentUploadStatePolicy
export type StudioDraftAttachment = StudioDraftAttachmentPolicy
export type AttachmentValidationIssue = AttachmentValidationIssuePolicy
export type SelectAttachmentResult = SelectAttachmentResultPolicy

export const MAX_IMAGE_ATTACHMENT_BYTES = 8 * 1024 * 1024

const API_BASE = (import.meta.env.VITE_API_BASE ?? '/api/v1').replace(/\/+$/, '')

const pendingFiles = new Map<string, File>()
const previewUrls = new Map<string, string>()

export function attachmentStateLabel(attachment: StudioDraftAttachment): string {
  return attachmentStateLabelPolicy(attachment)
}

export function attachmentCloudNotice(
  textOnly: boolean,
  targetName: string,
  hasImages = false,
): string {
  return attachmentCloudNoticePolicy(textOnly, targetName, hasImages)
}

export function restoreDraftAttachment(value: unknown): StudioDraftAttachment | null {
  return restoreDraftAttachmentPolicy(value)
}

export function selectAttachmentFiles(input: {
  files: File[]
  existing: StudioDraftAttachment[]
  textOnly: boolean
  maxCount?: number
  imagePolicy?: ImageAttachmentPolicy
}): SelectAttachmentResult {
  return buildAttachmentSelection({
    ...input,
    onAccepted: (id, file) => {
      const actual = file as File
      pendingFiles.set(id, actual)
      const imageMime = imageMimeForFile(actual.name, actual.type)
      if (imageMime && typeof URL !== 'undefined' && typeof URL.createObjectURL === 'function') {
        try {
          previewUrls.set(id, URL.createObjectURL(actual))
        } catch {
          // Preview is best-effort; upload still uses the real File.
        }
      }
    },
  })
}

// Re-select local files so removing a copy cannot revoke the source tab's preview
// or upload key. Never carry an uploaded attachment ID into a different conversation.
export function copyDraftAttachments(attachments: DraftAttachment[]): StudioDraftAttachment[] {
  return attachments.map(({ id, name, size, mime }) => {
    const file = pendingFiles.get(id)
    if (file) {
      const [copy] = selectAttachmentFiles({ files: [file], existing: [], textOnly: false }).attachments
      if (copy) return copy
    }
    return {
      id: newClientKey('att'), name, size, mime,
      state: 'error', needsReselection: true,
      error: '此附件仅在原草稿中可用，请移除后重新选择。',
    }
  })
}

/** Local object URL for a pending image attachment (revoked on removal). */
export function attachmentPreviewUrl(id: string): string | null {
  return previewUrls.get(id) ?? null
}

export function forgetDraftAttachment(id: string): void {
  pendingFiles.delete(id)
  const url = previewUrls.get(id)
  if (url) {
    try {
      URL.revokeObjectURL(url)
    } catch {
      // ignore revoke failures
    }
    previewUrls.delete(id)
  }
}

export function clearAttachmentRuntime(): void {
  for (const id of Array.from(previewUrls.keys())) forgetDraftAttachment(id)
  pendingFiles.clear()
}

function ensureIdempotencyKey(attachment: StudioDraftAttachment): string {
  if (!attachment.idempotencyKey) attachment.idempotencyKey = newClientKey('att-upload')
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
      attachment.idempotencyKey = newClientKey('att-upload')
    }
    const file = pendingFiles.get(attachment.id)
    if (!file) {
      // A restored uploaded attachment has a serverId and was skipped above.
      // Anything else lost its in-memory File after a reload.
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

export type { DraftAttachment }
