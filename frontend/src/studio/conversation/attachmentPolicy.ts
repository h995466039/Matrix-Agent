/**
 * Pure attachment validation / image capability policy helpers.
 *
 * Kept free of runtime imports and browser globals so the regression tests can
 * import this module directly with Node's type stripping. The runtime upload
 * layer lives in ../attachments.ts.
 */

export const MAX_ATTACHMENT_BYTES = 10 * 1024 * 1024
export const MAX_INLINE_TEXT_ATTACHMENT_BYTES = 128 * 1024
export const MAX_INLINE_TEXT_TOTAL_BYTES = 256 * 1024
export const MAX_ATTACHMENT_COUNT = 20

export const SUPPORTED_IMAGE_MIMES = ['image/png', 'image/jpeg', 'image/webp'] as const

export type AttachmentKind = 'text' | 'image'
export type AttachmentUploadState = 'local' | 'uploading' | 'uploaded' | 'error'

export interface StudioDraftAttachment {
  id: string
  name: string
  size?: number
  mime?: string
  state?: AttachmentUploadState | string
  idempotencyKey?: string
  serverId?: string
  uploadConversationId?: string
  uploadKind?: AttachmentKind
  error?: string
  needsReselection?: boolean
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

export interface ImageAttachmentPolicy {
  allowed: boolean
  mimes?: readonly string[]
  maxBytes?: number
  reason?: string
}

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

const MIME_EXTENSIONS: Record<string, string> = {
  'image/png': '.png',
  'image/jpeg': '.jpg',
  'image/webp': '.webp',
}

const EXECUTABLE_EXTENSIONS = new Set([
  '.exe', '.dll', '.com', '.msi', '.scr', '.sys', '.drv', '.ocx', '.cpl',
  '.bin', '.class', '.jar', '.wasm', '.so', '.dylib', '.o', '.obj', '.lib', '.a',
  '.bat', '.cmd', '.vbs', '.jse', '.wsf', '.wsh', '.hta', '.apk', '.app', '.dmg',
  '.iso', '.img', '.zip', '.7z', '.rar', '.tar', '.gz', '.tgz', '.bz2', '.xz',
])

function makeLocalKey(prefix: string): string {
  try {
    if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') {
      return `${prefix}-${crypto.randomUUID()}`
    }
  } catch {
    // fall through to time/random key
  }
  return `${prefix}-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 12)}`
}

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

export function normalizeImageMime(value: unknown): string | null {
  if (typeof value !== 'string') return null
  const mime = value.trim().toLowerCase()
  return (SUPPORTED_IMAGE_MIMES as readonly string[]).includes(mime) ? mime : null
}

export function imageMimeForFile(filename: string, type?: string | null): string | null {
  const ext = extensionOf(filename)
  return IMAGE_EXTENSIONS[ext] ?? normalizeImageMime(type)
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

export function isImageAttachment(
  attachment: Pick<StudioDraftAttachment, 'mime' | 'uploadKind' | 'name'>,
): boolean {
  if (attachment.uploadKind === 'image') return true
  if (normalizeImageMime(attachment.mime)) return true
  return Boolean(IMAGE_EXTENSIONS[extensionOf(attachment.name)])
}

export function attachmentStateLabel(attachment: StudioDraftAttachment): string {
  if (attachment.needsReselection) return '需重新选择'
  if (attachment.state === 'uploading') return '上传中'
  if (attachment.state === 'uploaded' || attachment.state === 'ready') return '已上传'
  if (attachment.state === 'error') return '上传失败'
  return '发送时上传'
}

export function attachmentCloudNotice(
  textOnly: boolean,
  targetName: string,
  hasImages = false,
): string {
  if (textOnly) {
    return `文本和代码附件随消息发送到云端模型${targetName ? `（${targetName}）` : ''}，请勿包含密钥或令牌。`
  }
  if (hasImages) {
    return `图片和附件随本条消息发送给${targetName || '当前目标'}。`
  }
  return '本地 Relay 仅随本条消息提交附件。'
}

function makeIdempotencyKey(): string {
  return makeLocalKey('att-upload')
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
  if (!attachment.serverId) {
    // Local File objects are in memory only and cannot survive a page reload.
    attachment.state = 'error'
    attachment.needsReselection = true
    attachment.error = '文件已失效，请移除后重新选择。'
  }
  return attachment
}

export function selectAttachmentFiles(input: {
  files: Array<Pick<File, 'name' | 'size' | 'type'>>
  existing: StudioDraftAttachment[]
  textOnly: boolean
  maxCount?: number
  imagePolicy?: ImageAttachmentPolicy
  onAccepted?: (id: string, file: Pick<File, 'name' | 'size' | 'type'>) => void
}): SelectAttachmentResult {
  const { files, existing, textOnly } = input
  const maxCount = Math.max(1, input.maxCount ?? MAX_ATTACHMENT_COUNT)
  const issues: AttachmentValidationIssue[] = []
  const accepted: StudioDraftAttachment[] = []
  let count = existing.length
  let totalTextBytes = existing
    .filter((attachment) => !isImageAttachment(attachment))
    .reduce((sum, attachment) => sum + (attachment.size ?? 0), 0)

  const policy = input.imagePolicy
  const imageAllowed = policy ? policy.allowed : !textOnly
  const allowedMimes = new Set(
    (policy?.mimes?.length ? policy.mimes : SUPPORTED_IMAGE_MIMES)
      .map((mime) => mime.trim().toLowerCase())
      .filter((mime) => (SUPPORTED_IMAGE_MIMES as readonly string[]).includes(mime)),
  )
  if (allowedMimes.size === 0 && imageAllowed) {
    for (const mime of SUPPORTED_IMAGE_MIMES) allowedMimes.add(mime)
  }
  const maxImageBytes =
    policy?.maxBytes && Number.isFinite(policy.maxBytes) && policy.maxBytes > 0
      ? Math.min(policy.maxBytes, MAX_ATTACHMENT_BYTES)
      : MAX_ATTACHMENT_BYTES

  for (const file of files) {
    const rawName = typeof file.name === 'string' ? file.name.trim() : ''
    if (count >= maxCount) {
      issues.push({ name: rawName || '未命名文件', reason: `最多只能添加 ${maxCount} 个附件。` })
      continue
    }
    const ext = extensionOf(rawName)
    const sniffedImage = normalizeImageMime(file.type)
    const imageMime = IMAGE_EXTENSIONS[ext] ?? sniffedImage
    const displayName =
      rawName ||
      (imageMime ? `pasted-image-${accepted.length + 1}${MIME_EXTENSIONS[imageMime] ?? ''}` : `file-${accepted.length + 1}`)
    if (isExecutableAttachmentName(displayName) || /msdownload|x-msdos-program|x-executable/.test(file.type ?? '')) {
      issues.push({ name: displayName, reason: '不支持可执行或二进制文件（包括 .exe）。' })
      continue
    }
    let kind: AttachmentKind | null = null
    let mime: string | null = null
    if (imageMime) {
      kind = 'image'
      mime = imageMime
    } else {
      const textMime = mappedTextMime(displayName)
      if (textMime) {
        kind = 'text'
        mime = textMime
      }
    }
    if (!kind || !mime) {
      const looksImage =
        Boolean(file.type && file.type.toLowerCase().startsWith('image/')) ||
        Boolean(IMAGE_EXTENSIONS[ext])
      if (looksImage) {
        issues.push({
          name: displayName,
          reason: '仅支持 PNG / JPEG / WebP 图片附件。',
        })
      } else {
        issues.push({ name: displayName, reason: '仅支持常见纯文本/代码文件（如 .txt/.md/.json/.py/.ts）或受支持的图片。' })
      }
      continue
    }
    if (kind === 'image') {
      if (!imageAllowed || !allowedMimes.has(mime)) {
        issues.push({
          name: displayName,
          reason:
            policy?.reason ||
            (textOnly
              ? '当前文本模型不支持图片附件，仅支持小型纯文本/代码附件。'
              : `当前模型不支持 ${mime} 图片。`),
        })
        continue
      }
      if (file.size <= 0) {
        issues.push({ name: displayName, reason: '文件内容为空。' })
        continue
      }
      if (file.size > maxImageBytes) {
        issues.push({
          name: displayName,
          reason: `图片超过 ${formatAttachmentSize(maxImageBytes)} 上限。`,
        })
        continue
      }
    } else {
      if (file.size <= 0) {
        issues.push({ name: displayName, reason: '文件内容为空。' })
        continue
      }
      if (file.size > MAX_ATTACHMENT_BYTES) {
        issues.push({ name: displayName, reason: `文件超过 ${formatAttachmentSize(MAX_ATTACHMENT_BYTES)} 上限。` })
        continue
      }
      if (textOnly && file.size > MAX_INLINE_TEXT_ATTACHMENT_BYTES) {
        issues.push({
          name: displayName,
          reason: `文本附件超过单文件 ${formatAttachmentSize(MAX_INLINE_TEXT_ATTACHMENT_BYTES)} 上限。`,
        })
        continue
      }
      if (totalTextBytes + file.size > MAX_INLINE_TEXT_TOTAL_BYTES) {
        issues.push({
          name: displayName,
          reason: `文本附件总大小超过 ${formatAttachmentSize(MAX_INLINE_TEXT_TOTAL_BYTES)} 上限。`,
        })
        continue
      }
      totalTextBytes += file.size
    }
    const id = makeLocalKey('att')
    input.onAccepted?.(id, file)
    accepted.push({
      id,
      name: displayName,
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

export interface ImageSupport {
  allowed: boolean
  mimes: string[]
  maxBytes: number
  reason: string
}

/**
 * Resolve whether the currently selected model can accept image input. This is
 * shared by selection (block invalid images early) and send (block if the user
 * switches to a text model after attaching an image).
 */
export function imageSupportForModel(input: {
  isOpenCodeGo?: boolean
  modelMimeTypes?: readonly string[] | null
  modelMaxBytes?: number | null
  visionEnabled?: boolean
  modelName?: string
}): ImageSupport {
  if (input.visionEnabled === false) {
    return {
      allowed: false,
      mimes: [],
      maxBytes: 0,
      reason: '当前后端未开启图片输入能力（visionInput=false），不能发送图片。',
    }
  }
  if (input.isOpenCodeGo) {
    return {
      allowed: false,
      mimes: [],
      maxBytes: 0,
      reason: 'OpenCode Go 文本模型不支持图片附件；仅支持文本/代码附件。',
    }
  }
  const mimes = Array.from(
    new Set(
      (input.modelMimeTypes ?? [])
        .map((mime) => normalizeImageMime(mime))
        .filter((mime): mime is string => Boolean(mime)),
    ),
  )
  if (mimes.length === 0) {
    return {
      allowed: false,
      mimes: [],
      maxBytes: 0,
      reason: `${input.modelName ? `模型 ${input.modelName} ` : '当前模型'}不支持图片输入（文本模型）。`,
    }
  }
  const maxBytes =
    input.modelMaxBytes && Number.isFinite(input.modelMaxBytes) && input.modelMaxBytes > 0
      ? Math.min(input.modelMaxBytes, MAX_ATTACHMENT_BYTES)
      : MAX_ATTACHMENT_BYTES
  return { allowed: true, mimes, maxBytes, reason: '' }
}

export interface AttachmentSendValidation {
  ok: boolean
  hasContent: boolean
  hasImages: boolean
  hasTextAttachments: boolean
  reason: string
}

export function validateAttachmentSend(input: {
  body: string
  attachments: StudioDraftAttachment[]
  imageSupport: ImageSupport
  route: 'reply' | 'task'
}): AttachmentSendValidation {
  const body = input.body.trim()
  const images = input.attachments.filter(isImageAttachment)
  const textAttachments = input.attachments.filter((attachment) => !isImageAttachment(attachment))
  const hasImages = images.length > 0
  const hasContent = Boolean(body) || hasImages
  if (!hasContent) {
    return {
      ok: false,
      hasContent: false,
      hasImages: false,
      hasTextAttachments: textAttachments.length > 0,
      reason: textAttachments.length ? '请补充对附件的处理要求。' : '',
    }
  }
  const blocked = input.attachments.find((item) => item.needsReselection || item.state === 'uploading')
  if (blocked) {
    return {
      ok: false,
      hasContent,
      hasImages,
      hasTextAttachments: textAttachments.length > 0,
      reason: blocked.error || `附件 ${blocked.name} 正在上传，请稍候再发送。`,
    }
  }
  if (hasImages) {
    if (!input.imageSupport.allowed) {
      return {
        ok: false,
        hasContent,
        hasImages,
        hasTextAttachments: textAttachments.length > 0,
        reason: input.imageSupport.reason || '当前模型不支持图片输入。',
      }
    }
    for (const image of images) {
      const mime = normalizeImageMime(image.mime)
      if (!mime || !input.imageSupport.mimes.includes(mime)) {
        return {
          ok: false,
          hasContent,
          hasImages,
          hasTextAttachments: textAttachments.length > 0,
          reason: `当前模型不支持 ${image.mime || '该类型'} 图片附件。`,
        }
      }
      if ((image.size ?? 0) > input.imageSupport.maxBytes) {
        return {
          ok: false,
          hasContent,
          hasImages,
          hasTextAttachments: textAttachments.length > 0,
          reason: `图片 ${image.name} 超过 ${formatAttachmentSize(input.imageSupport.maxBytes)} 上限。`,
        }
      }
    }
    if (!body && input.route === 'task') {
      return {
        ok: false,
        hasContent,
        hasImages,
        hasTextAttachments: textAttachments.length > 0,
        reason: '纯图片没有正文，不能作为工程任务发送。',
      }
    }
  }
  return {
    ok: true,
    hasContent,
    hasImages,
    hasTextAttachments: textAttachments.length > 0,
    reason: '',
  }
}
