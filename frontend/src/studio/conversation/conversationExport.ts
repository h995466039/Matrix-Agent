/**
 * Pure Markdown export for a conversation projection. Includes user and
 * assistant messages in sequence order (tool rows are intentionally omitted);
 * code fences inside message bodies stay intact. No runtime imports so unit
 * tests can load this file directly.
 */

export interface ExportItemLike {
  id: string
  seq?: number
  kind: string
  sourceType?: string | null
  authorRef?: string | null
  body?: string | null
  payload?: Record<string, unknown> | null
  createdAt?: string | null
}

export interface ExportAttachmentLike {
  id: string
  filename?: string | null
  mime?: string | null
}

export interface ConversationExportInput {
  conversation: {
    id: string
    code?: string | null
    title?: string | null
  }
  items: ReadonlyArray<ExportItemLike>
  attachments?: ReadonlyArray<ExportAttachmentLike> | null
  exportedAt?: Date | string | number
}

function asRecord(value: unknown): Record<string, unknown> {
  return value && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {}
}

function asString(value: unknown): string {
  return typeof value === 'string' ? value : ''
}

function pad2(input: number): string {
  return String(input).padStart(2, '0')
}

function formatTimestamp(value: string | null | undefined): string {
  if (!value) return ''
  const date = new Date(value)
  if (Number.isNaN(date.getTime())) return value
  return `${date.getFullYear()}-${pad2(date.getMonth() + 1)}-${pad2(date.getDate())} ${pad2(date.getHours())}:${pad2(date.getMinutes())}`
}

function authorNameOf(item: ExportItemLike): string {
  const payload = asRecord(item.payload)
  if (item.sourceType === 'studio_user' || item.sourceType === 'user_input' || item.authorRef === 'user') {
    return '我'
  }
  return (
    asString(payload.authorName) ||
    asString(payload.targetName) ||
    (item.authorRef?.startsWith('member:')
      ? '团队成员'
      : item.authorRef === 'coordinator'
        ? '协调员'
        : item.authorRef === 'system'
          ? '系统'
          : '助手')
  )
}

function targetNoteOf(item: ExportItemLike): string {
  const payload = asRecord(item.payload)
  const targetName = asString(payload.targetName)
  const modelId = asString(payload.modelId)
  if (!targetName && !modelId) return ''
  const target = [targetName, modelId && modelId !== targetName ? modelId : ''].filter(Boolean).join(' · ')
  return target ? `发给 ${target}` : ''
}

function attachmentNamesOf(
  item: ExportItemLike,
  attachmentsById: Map<string, ExportAttachmentLike>,
): string[] {
  const payload = asRecord(item.payload)
  const ids = Array.isArray(payload.attachmentIds) ? payload.attachmentIds : []
  const names: string[] = []
  for (const raw of ids) {
    const id = typeof raw === 'string' ? raw : ''
    const record = id ? attachmentsById.get(id) : undefined
    if (record?.filename) names.push(record.filename)
  }
  return names
}

export function buildConversationMarkdown(input: ConversationExportInput): string {
  const items = input.items
    .filter((item) => item.kind === 'message')
    .map((item, index) => ({ item, index }))
    .toSorted((left, right) => {
      const leftSeq = typeof left.item.seq === 'number' ? left.item.seq : left.index
      const rightSeq = typeof right.item.seq === 'number' ? right.item.seq : right.index
      return leftSeq - rightSeq || left.index - right.index
    })
    .map((entry) => entry.item)
  const attachmentsById = new Map<string, ExportAttachmentLike>()
  for (const attachment of input.attachments ?? []) attachmentsById.set(attachment.id, attachment)
  const rawTitle = input.conversation.title?.trim() || ''
  const title =
    rawTitle
      .split(/\r?\n/)
      .map((part) => part.trim())
      .find(Boolean)
      ?.replace(/^#{1,6}\s+/, '')
      .replace(/^>\s*/, '')
      .replace(/^[-*+]\s+/, '')
      .trim() || '未命名会话'
  const exportedAt = input.exportedAt == null ? new Date() : new Date(input.exportedAt)
  const exportedLabel = Number.isNaN(exportedAt.getTime()) ? '' : formatTimestamp(exportedAt.toISOString())
  const lines: string[] = [`# ${title}`, '']
  const meta: string[] = []
  if (input.conversation.code) meta.push(`会话代码：${input.conversation.code}`)
  meta.push(`会话 ID：${input.conversation.id}`)
  if (exportedLabel) meta.push(`导出时间：${exportedLabel}`)
  lines.push(`> ${meta.join(' · ')}`, '')
  if (!items.length) {
    lines.push('_该会话没有可导出的消息。_', '')
    return lines.join('\n')
  }
  for (const item of items) {
    const author = authorNameOf(item)
    const time = formatTimestamp(item.createdAt)
    const body = (item.body ?? '').trim()
    const targetNote = targetNoteOf(item)
    const attachmentNames = attachmentNamesOf(item, attachmentsById)
    lines.push(`## ${author}${time ? ` · ${time}` : ''}`, '')
    if (targetNote) lines.push(`> ${targetNote}`, '')
    if (attachmentNames.length) lines.push(`> 附件：${attachmentNames.join('、')}`, '')
    lines.push(body || '_（无正文）_', '')
  }
  return lines.join('\n').trimEnd() + '\n'
}

export function conversationMarkdownFilename(title: string | null | undefined, fallback: string): string {
  const raw = (title ?? '').trim() || fallback || 'conversation'
  const cleaned = raw
    .replace(/^#{1,6}\s+/, '')
    .replace(/[\\/:*?"<>|]+/g, '-')
    .replace(/[\s\S]/g, (char) => {
      const code = char.charCodeAt(0)
      return code < 32 || code === 127 ? ' ' : char
    })
    .replace(/\s+/g, ' ')
    .replace(/^[.\-\s]+|[.\-\s]+$/g, '')
    .slice(0, 64)
  return `${cleaned || 'conversation'}.md`
}
