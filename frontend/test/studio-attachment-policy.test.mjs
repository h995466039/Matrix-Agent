import assert from 'node:assert/strict'
import test from 'node:test'
import {
  MAX_ATTACHMENT_BYTES,
  formatAttachmentSize,
  imageSupportForModel,
  isImageAttachment,
  restoreDraftAttachment,
  selectAttachmentFiles,
  validateAttachmentSend,
} from '../src/studio/conversation/attachmentPolicy.ts'

const PNG = { name: 'pixel.png', size: 120, type: 'image/png' }
const JPEG = { name: 'photo.jpg', size: 240, type: 'image/jpeg' }
const WEBP = { name: 'snap.webp', size: 360, type: 'image/webp' }
const TEXT = { name: 'notes.md', size: 80, type: 'text/markdown' }

const visionSupport = imageSupportForModel({
  modelMimeTypes: ['image/png', 'image/jpeg', 'image/webp'],
  modelMaxBytes: 8 * 1024 * 1024,
})

test('attachment selection accepts real PNG/JPEG/WebP by extension or pasted MIME', () => {
  const accepted = new Map()
  const result = selectAttachmentFiles({
    files: [PNG, JPEG, WEBP, { name: 'blob', size: 90, type: 'image/png' }, TEXT],
    existing: [],
    textOnly: false,
    imagePolicy: { allowed: true, mimes: visionSupport.mimes, maxBytes: visionSupport.maxBytes },
    onAccepted: (id, file) => accepted.set(id, file.name),
  })
  assert.equal(result.issues.length, 0)
  assert.equal(result.acceptedCount, 5)
  assert.equal(accepted.size, 5)
  const kinds = result.attachments.map((item) => [item.name, item.uploadKind, item.mime])
  assert.deepEqual(kinds, [
    ['pixel.png', 'image', 'image/png'],
    ['photo.jpg', 'image', 'image/jpeg'],
    ['snap.webp', 'image', 'image/webp'],
    ['blob', 'image', 'image/png'],
    ['notes.md', 'text', 'text/markdown'],
  ])
  assert.ok(result.attachments.every((item) => item.idempotencyKey))
})

test('attachment selection blocks unsupported images, text-only models and limit overflows', () => {
  const textOnly = selectAttachmentFiles({
    files: [PNG],
    existing: [],
    textOnly: true,
  })
  assert.equal(textOnly.acceptedCount, 0)
  assert.match(textOnly.issues[0].reason, /不支持图片/)

  const gif = selectAttachmentFiles({
    files: [{ name: 'anim.gif', size: 10, type: 'image/gif' }],
    existing: [],
    textOnly: false,
    imagePolicy: { allowed: true, mimes: visionSupport.mimes, maxBytes: visionSupport.maxBytes },
  })
  assert.equal(gif.acceptedCount, 0)
  assert.match(gif.issues[0].reason, /PNG \/ JPEG \/ WebP/)

  const tooBig = selectAttachmentFiles({
    files: [{ ...PNG, size: 8 * 1024 * 1024 + 1 }],
    existing: [],
    textOnly: false,
    imagePolicy: { allowed: true, mimes: visionSupport.mimes, maxBytes: visionSupport.maxBytes },
  })
  assert.equal(tooBig.acceptedCount, 0)
  assert.match(tooBig.issues[0].reason, /上限/)

  const count = selectAttachmentFiles({
    files: [PNG, JPEG],
    existing: [{ id: 'a1', name: 'old.png', size: 10, mime: 'image/png', uploadKind: 'image' }],
    textOnly: false,
    maxCount: 2,
    imagePolicy: { allowed: true, mimes: visionSupport.mimes, maxBytes: visionSupport.maxBytes },
  })
  assert.equal(count.acceptedCount, 1)
  assert.equal(count.issues.length, 1)
  assert.match(count.issues[0].reason, /最多只能添加 2 个附件/)
})

test('image capability policy distinguishes vision, text and OpenCode Go models', () => {
  assert.equal(imageSupportForModel({ isOpenCodeGo: true, modelMimeTypes: ['image/png'] }).allowed, false)
  assert.match(
    imageSupportForModel({ isOpenCodeGo: true, modelMimeTypes: ['image/png'] }).reason,
    /OpenCode Go/,
  )
  const text = imageSupportForModel({ modelMimeTypes: [] })
  assert.equal(text.allowed, false)
  assert.match(text.reason, /不支持图片/)
  assert.equal(visionSupport.allowed, true)
  assert.deepEqual(visionSupport.mimes, ['image/png', 'image/jpeg', 'image/webp'])
  assert.equal(visionSupport.maxBytes, 8 * 1024 * 1024)
  const pngOnly = imageSupportForModel({ modelMimeTypes: ['image/png'] })
  assert.deepEqual(pngOnly.mimes, ['image/png'])
  assert.equal(
    imageSupportForModel({ modelMimeTypes: ['image/png'], modelMaxBytes: MAX_ATTACHMENT_BYTES * 3 }).maxBytes,
    MAX_ATTACHMENT_BYTES,
  )
})

test('send validation allows body-less images only for vision reply models and blocks errors', () => {
  const image = {
    id: 'att-1',
    name: 'pixel.png',
    size: 120,
    mime: 'image/png',
    uploadKind: 'image',
    state: 'uploaded',
  }
  const allowed = validateAttachmentSend({
    body: '',
    attachments: [image],
    imageSupport: visionSupport,
    route: 'reply',
  })
  assert.equal(allowed.ok, true)
  assert.equal(allowed.hasContent, true)
  assert.equal(allowed.hasImages, true)

  const blockedText = validateAttachmentSend({
    body: '',
    attachments: [image],
    imageSupport: imageSupportForModel({ modelMimeTypes: [] }),
    route: 'reply',
  })
  assert.equal(blockedText.ok, false)
  assert.match(blockedText.reason, /不支持图片/)

  const blockedGo = validateAttachmentSend({
    body: 'describe this',
    attachments: [image],
    imageSupport: imageSupportForModel({ isOpenCodeGo: true, modelMimeTypes: ['image/png'] }),
    route: 'reply',
  })
  assert.equal(blockedGo.ok, false)
  assert.match(blockedGo.reason, /OpenCode Go/)

  const blockedTask = validateAttachmentSend({
    body: '',
    attachments: [image],
    imageSupport: visionSupport,
    route: 'task',
  })
  assert.equal(blockedTask.ok, false)
  assert.match(blockedTask.reason, /工程任务/)

  const uploading = validateAttachmentSend({
    body: 'look',
    attachments: [{ ...image, state: 'uploading' }],
    imageSupport: visionSupport,
    route: 'reply',
  })
  assert.equal(uploading.ok, false)
  assert.match(uploading.reason, /正在上传/)

  // Failed uploads stay retryable on send with the same stable idempotency key.
  const failed = validateAttachmentSend({
    body: 'look',
    attachments: [{ ...image, state: 'error', error: 'HTTP 500' }],
    imageSupport: visionSupport,
    route: 'reply',
  })
  assert.equal(failed.ok, true)

  const pngOnly = validateAttachmentSend({
    body: 'look',
    attachments: [{ ...image, name: 'photo.jpg', mime: 'image/jpeg' }],
    imageSupport: imageSupportForModel({ modelMimeTypes: ['image/png'] }),
    route: 'reply',
  })
  assert.equal(pngOnly.ok, false)
  assert.match(pngOnly.reason, /image\/jpeg/)

  const textOnlyNoBody = validateAttachmentSend({
    body: '   ',
    attachments: [{ id: 't', name: 'a.txt', size: 10, mime: 'text/plain', uploadKind: 'text' }],
    imageSupport: visionSupport,
    route: 'reply',
  })
  assert.equal(textOnlyNoBody.ok, false)
  assert.equal(textOnlyNoBody.hasContent, false)
})

test('attachment helpers preserve restore metadata and image detection', () => {
  const restored = restoreDraftAttachment({
    id: 'att-9',
    name: 'pixel.png',
    size: 12,
    mime: 'image/png',
    state: 'uploaded',
    serverId: 'ATT-1',
    uploadConversationId: 'CNV-1',
  })
  assert.equal(restored?.id, 'att-9')
  assert.equal(restored?.uploadKind, 'image')
  assert.equal(restored?.serverId, 'ATT-1')
  assert.ok(restored?.idempotencyKey)
  assert.equal(isImageAttachment(restored), true)
  assert.equal(formatAttachmentSize(1536), '1.5 KiB')
})
