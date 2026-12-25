import assert from 'node:assert/strict'
import test from 'node:test'
import {
  annotatedFileName,
  appendAnnotationNotes,
  buildAnnotationNotes,
  clampAnnotationBox,
  computeAnnotatedOutputSize,
  fitImageSize,
  mapClientPointToImage,
  normalizeBox,
} from '../src/studio/conversation/imageAnnotation.ts'
import {
  isImageAttachmentMime,
  missingAttachmentsLabel,
  normalizeAttachmentIds,
  pendingImageAriaLabel,
  resolveMessageAttachments,
  sentImageAriaLabel,
} from '../src/studio/conversation/attachmentDisplay.ts'

test('annotation pointer mapping converts display scale and offset to natural image pixels', () => {
  const rect = { left: 100, top: 50, width: 400, height: 200 }
  assert.deepEqual(mapClientPointToImage(300, 150, rect, 800, 400), { x: 400, y: 200 })
  assert.deepEqual(mapClientPointToImage(100, 50, rect, 800, 400), { x: 0, y: 0 })
  assert.deepEqual(mapClientPointToImage(500, 250, rect, 800, 400), { x: 800, y: 400 })
  assert.deepEqual(mapClientPointToImage(-50, 999, rect, 800, 400), { x: 0, y: 400 })
  assert.equal(mapClientPointToImage(10, 10, { ...rect, width: 0 }, 800, 400), null)
  assert.equal(mapClientPointToImage(10, 10, rect, 0, 400), null)
  assert.equal(mapClientPointToImage(Number.NaN, 10, rect, 800, 400), null)
})

test('annotation boxes normalize reverse drags and stay inside the image', () => {
  assert.deepEqual(normalizeBox({ x: 120, y: 80 }, { x: 20, y: 10 }), {
    x: 20,
    y: 10,
    width: 100,
    height: 70,
  })
  assert.deepEqual(
    clampAnnotationBox({ x: -20, y: 30, width: 160, height: 200 }, 100, 120),
    { x: 0, y: 30, width: 100, height: 90 },
  )
})

test('annotated export caps the longest edge while preserving aspect ratio', () => {
  assert.deepEqual(computeAnnotatedOutputSize(4000, 2000), { width: 2048, height: 1024 })
  assert.deepEqual(computeAnnotatedOutputSize(1000, 4096), { width: 500, height: 2048 })
  assert.deepEqual(computeAnnotatedOutputSize(800, 600), { width: 800, height: 600 })
  assert.deepEqual(computeAnnotatedOutputSize(2000, 1000, 1000), { width: 1000, height: 500 })
  assert.deepEqual(computeAnnotatedOutputSize(0, 0), { width: 1, height: 1 })
})

test('viewer fit calculation preserves aspect ratio within the available stage', () => {
  assert.deepEqual(fitImageSize(2000, 1000, 500, 500), { width: 500, height: 250 })
  assert.deepEqual(fitImageSize(100, 50, 500, 500), { width: 400, height: 200 })
  assert.deepEqual(fitImageSize(50, 50, 500, 500), { width: 200, height: 200 })
  assert.deepEqual(fitImageSize(0, 50, 500, 500), { width: 0, height: 0 })
})

test('annotated filenames use the annotated- prefix and png extension', () => {
  assert.equal(annotatedFileName('photo.png'), 'annotated-photo.png')
  assert.equal(annotatedFileName('截图 2026.01.jpg'), 'annotated-截图 2026.01.png')
  assert.equal(annotatedFileName('dir/photo.jpg'), 'annotated-dir-photo.png')
  assert.equal(annotatedFileName('   '), 'annotated-image.png')
})

test('annotation notes keep pin/box numbers and skip blank notes', () => {
  const marks = [
    { id: 'p1', kind: 'pin', x: 10, y: 20, note: ' 按钮偏移 ' },
    { id: 'b1', kind: 'box', x: 30, y: 40, width: 50, height: 60, note: '   ' },
    { id: 'b2', kind: 'box', x: 80, y: 90, width: 20, height: 30, note: '这里需要加边距' },
  ]
  assert.equal(
    buildAnnotationNotes('screen.png', marks),
    '图片标注（screen.png）：\n1. 按钮偏移\n3. 这里需要加边距',
  )
  assert.equal(
    buildAnnotationNotes('screen.png', [marks[1]]),
    '',
  )
})

test('annotation notes append after existing draft text without replacing it', () => {
  const notes = '图片标注（screen.png）：\n1. 按钮偏移'
  assert.equal(appendAnnotationNotes('', notes), notes)
  assert.equal(appendAnnotationNotes('   \n', notes), notes)
  assert.equal(appendAnnotationNotes('帮我看下这个界面', notes), `帮我看下这个界面\n\n${notes}`)
  assert.equal(appendAnnotationNotes('原文\n\n', notes), `原文\n\n${notes}`)
  assert.equal(appendAnnotationNotes('原文', ''), '原文')
})

test('message attachment display helpers resolve image, text and missing metadata', () => {
  const records = [
    { id: 'att-img', filename: 'pixel.png', mime: 'image/PNG' },
    { id: 'att-txt', filename: 'notes.md', mime: 'text/markdown' },
  ]
  assert.deepEqual(normalizeAttachmentIds([' att-img ', '', 3, 'att-img', 'att-missing']), [
    'att-img',
    'att-missing',
  ])
  assert.equal(isImageAttachmentMime(' image/jpeg'), true)
  assert.equal(isImageAttachmentMime('text/plain'), false)
  assert.deepEqual(
    resolveMessageAttachments(['att-img', 'att-txt', 'att-missing'], records).map((entry) => ({
      id: entry.id,
      kind: entry.kind,
      filename: entry.record?.filename ?? null,
    })),
    [
      { id: 'att-img', kind: 'image', filename: 'pixel.png' },
      { id: 'att-txt', kind: 'text', filename: 'notes.md' },
      { id: 'att-missing', kind: 'missing', filename: null },
    ],
  )
  assert.equal(sentImageAriaLabel('pixel.png'), '查看图片 pixel.png')
  assert.equal(pendingImageAriaLabel('pixel.png'), '预览图片 pixel.png')
  assert.equal(missingAttachmentsLabel(2), '2 个附件')
})
