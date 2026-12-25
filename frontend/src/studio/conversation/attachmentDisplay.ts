/**
 * Pure helpers for displaying user-message attachments in the timeline.
 * Free of runtime imports/browser globals for Node test import.
 */

export type MessageAttachmentKind = 'image' | 'text' | 'missing'

export interface MessageAttachmentLike {
  id: string
  filename: string
  mime: string
}

export interface ResolvedMessageAttachment<T extends MessageAttachmentLike = MessageAttachmentLike> {
  id: string
  record: T | null
  kind: MessageAttachmentKind
}

export function normalizeAttachmentIds(value: unknown): string[] {
  if (!Array.isArray(value)) return []
  const seen = new Set<string>()
  const ids: string[] = []
  for (const entry of value) {
    if (typeof entry !== 'string') continue
    const id = entry.trim()
    if (!id || seen.has(id)) continue
    seen.add(id)
    ids.push(id)
  }
  return ids
}

export function isImageAttachmentMime(mime: unknown): boolean {
  return typeof mime === 'string' && mime.trim().toLowerCase().startsWith('image/')
}

export function resolveMessageAttachments<T extends MessageAttachmentLike>(
  attachmentIds: readonly string[],
  records: readonly T[] | null | undefined,
): ResolvedMessageAttachment<T>[] {
  const byId = new Map<string, T>()
  for (const record of records ?? []) {
    if (record && typeof record.id === 'string' && record.id) byId.set(record.id, record)
  }
  return attachmentIds.map((id) => {
    const record = byId.get(id) ?? null
    return {
      id,
      record,
      kind: record ? (isImageAttachmentMime(record.mime) ? 'image' : 'text') : 'missing',
    }
  })
}

export function sentImageAriaLabel(filename: string): string {
  return `查看图片 ${filename}`
}

export function pendingImageAriaLabel(filename: string): string {
  return `预览图片 ${filename}`
}

export function missingAttachmentsLabel(count: number): string {
  return `${Math.max(0, Math.floor(count))} 个附件`
}
