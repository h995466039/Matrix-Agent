// Deterministic browser E2E for the multimodal conversation UI.
// Uses the real built Studio React page, the real backend with an isolated
// temp data dir and the seeded fixture vision target (图文对话 / mdl-vision).
// No external network, provider or credential is used; replies come from the
// built-in fixture adapter.
//
// Run after `npm run build`:
//   node tests/e2e/studio-multimodal-chat.mjs
import assert from 'node:assert/strict'
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { deflateSync } from 'node:zlib'
import {
  apiFactory,
  launchBrowser,
  makeRoot,
  ok,
  startRelay,
  stopRelay,
  waitFor,
} from '../ui/lib/harness.mjs'

const SOURCE_FILENAME = 'e2e-vision-source.png'
const ANNOTATED_FILENAME = 'annotated-e2e-vision-source.png'
const NOTE_IN_DRAFT = 'E2E 标注说明'
const NOTE_FROM_SENT = '来自已发送图片的标注'
const TEXT_FILENAME = 'followup-notes.txt'
const FOLLOWUP_BODY = '继续说明图片内容'
const PNG_WIDTH = 640
const PNG_HEIGHT = 400

// ---------- deterministic PNG fixture (no external assets) ----------

let crcTable = null
function crc32(bytes) {
  if (!crcTable) {
    crcTable = new Uint32Array(256)
    for (let index = 0; index < 256; index += 1) {
      let value = index
      for (let bit = 0; bit < 8; bit += 1) {
        value = value & 1 ? 0xedb88320 ^ (value >>> 1) : value >>> 1
      }
      crcTable[index] = value >>> 0
    }
  }
  let crc = 0xffffffff
  for (let index = 0; index < bytes.length; index += 1) {
    crc = crcTable[(crc ^ bytes[index]) & 0xff] ^ (crc >>> 8)
  }
  return (crc ^ 0xffffffff) >>> 0
}

function pngChunk(type, data) {
  const length = Buffer.alloc(4)
  length.writeUInt32BE(data.length, 0)
  const typeBytes = Buffer.from(type, 'ascii')
  const crcBytes = Buffer.alloc(4)
  crcBytes.writeUInt32BE(crc32(Buffer.concat([typeBytes, data])), 0)
  return Buffer.concat([length, typeBytes, data, crcBytes])
}

function encodePng(width, height, pixelAt) {
  const stride = width * 3 + 1
  const raw = Buffer.alloc(stride * height)
  for (let y = 0; y < height; y += 1) {
    const rowStart = y * stride
    raw[rowStart] = 0
    for (let x = 0; x < width; x += 1) {
      const [r, g, b] = pixelAt(x, y)
      const offset = rowStart + 1 + x * 3
      raw[offset] = r
      raw[offset + 1] = g
      raw[offset + 2] = b
    }
  }
  const ihdr = Buffer.alloc(13)
  ihdr.writeUInt32BE(width, 0)
  ihdr.writeUInt32BE(height, 4)
  ihdr[8] = 8 // bit depth
  ihdr[9] = 2 // color type: truecolor RGB
  ihdr[10] = 0
  ihdr[11] = 0
  ihdr[12] = 0
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    pngChunk('IHDR', ihdr),
    pngChunk('IDAT', deflateSync(raw, { level: 9 })),
    pngChunk('IEND', Buffer.alloc(0)),
  ])
}

function buildSourcePng() {
  const clamp = (value) => Math.max(0, Math.min(255, Math.round(value)))
  const inRect = (x, y, x0, y0, x1, y1) => x >= x0 && x < x1 && y >= y0 && y < y1
  return encodePng(PNG_WIDTH, PNG_HEIGHT, (x, y) => {
    const tx = x / (PNG_WIDTH - 1)
    const ty = y / (PNG_HEIGHT - 1)
    let r = 22 + 30 * tx + 8 * ty
    let g = 74 - 28 * tx + 18 * ty
    let b = 96 + 46 * tx - 14 * ty
    if (x % 80 === 0 || y % 80 === 0) {
      r += 18
      g += 18
      b += 18
    }
    const sunDistance = Math.hypot(x - 462, y - 122)
    if (sunDistance <= 54) {
      r = 255
      g = 190
      b = 82
    } else if (sunDistance <= 61) {
      r = 255
      g = 228
      b = 188
    }
    if (inRect(x, y, 62, 218, 318, 336)) {
      r = 238
      g = 242
      b = 246
      if (inRect(x, y, 84, 240, 268, 254)) {
        r = 52
        g = 104
        b = 138
      }
      if (inRect(x, y, 84, 268, 296, 279)) {
        r = 219
        g = 92
        b = 62
      }
      if (inRect(x, y, 84, 293, 240, 304)) {
        r = 70
        g = 142
        b = 106
      }
      if (inRect(x, y, 84, 314, 200, 322)) {
        r = 160
        g = 170
        b = 182
      }
    }
    if (y > 270 && x > 360 && x < 600) {
      const peak = 270 + Math.abs(x - 480) * 0.55
      if (y > peak) {
        r = 36
        g = 54
        b = 88
        if (y - peak < 5) {
          r = 96
          g = 128
          b = 172
        }
      }
    }
    return [clamp(r), clamp(g), clamp(b)]
  })
}

// ---------- UI helpers ----------

async function waitViewerImage(page) {
  await page.waitForFunction(
    () => {
      const img = document.querySelector('dialog.conv-image-viewer[open] .conv-viewer-image')
      return Boolean(img && img.complete && img.naturalWidth > 0)
    },
    null,
    { timeout: 15_000 },
  )
}

async function waitViewerClosed(page) {
  await page.waitForFunction(
    () => !document.querySelector('dialog.conv-image-viewer[open]'),
    null,
    { timeout: 15_000 },
  )
}

async function waitAnnotateReady(page) {
  await page.waitForFunction(
    () => {
      const button = document.querySelector('dialog.conv-image-viewer[open] .conv-viewer-annotate')
      return Boolean(button && !button.disabled)
    },
    null,
    { timeout: 15_000 },
  )
}

async function waitToastGone(page) {
  await page
    .waitForFunction(() => !document.querySelector('#toast'), null, { timeout: 8_000 })
    .catch(() => {})
}

function imageChipFor(page, filename) {
  return page.locator('.conv-ref--image').filter({
    has: page.locator(`button.conv-ref-thumb[aria-label="预览图片 ${filename}"]`),
  })
}

async function waitSentImageLoaded(page, expectedCount = 1) {
  await page.waitForFunction(
    (count) => {
      const buttons = Array.from(
        document.querySelectorAll('.conv-user-image[data-attachment-kind="image"]'),
      )
      if (buttons.length < count) return false
      return buttons.every((button) => {
        const img = button.querySelector('img')
        return Boolean(img && img.complete && img.naturalWidth > 0)
      })
    },
    expectedCount,
    { timeout: 15_000 },
  )
}

async function main() {
  let server = null
  let browser = null
  let context = null
  let page = null
  let root = ''
  let shotsDir = ''
  const pageErrors = []
  const consoleErrors = []
  const httpErrors = []

  try {
    root = makeRoot('relay-studio-multimodal-')
    shotsDir = join(root, 'shots')
    mkdirSync(shotsDir, { recursive: true })

    const sourcePngPath = join(root, SOURCE_FILENAME)
    const sourcePngBytes = buildSourcePng()
    writeFileSync(sourcePngPath, sourcePngBytes)
    assert.equal(sourcePngBytes.subarray(0, 8).toString('hex'), '89504e470d0a1a0a')
    const textFilePath = join(root, TEXT_FILENAME)
    writeFileSync(textFilePath, 'E2E 文本附件：验证文本附件芯片与上传。\n', 'utf8')

    server = await startRelay({ root })
    const api = apiFactory(server)
    browser = await launchBrowser(false)
    context = await browser.newContext({
      baseURL: server.baseUrl,
      viewport: { width: 1440, height: 960 },
      colorScheme: 'dark',
    })
    page = await context.newPage()
    page.setDefaultTimeout(20_000)
    page.on('pageerror', (error) => pageErrors.push(String(error)))
    page.on('console', (message) => {
      if (message.type() === 'error' && !/Failed to load resource/i.test(message.text())) {
        consoleErrors.push(message.text())
      }
    })
    page.on('response', (response) => {
      if (response.status() >= 400) {
        const url = new URL(response.url())
        httpErrors.push(`${response.request().method()} ${url.pathname} ${response.status()}`)
      }
    })

    // 1. Seeded fixture vision target is exposed by the real backend.
    const targets = ok(
      await api('GET', '/studio/targets?kind=model&limit=100'),
      'list model targets',
    ).items
    const visionTarget = targets.find((entry) => entry.id === 'mdl-vision')
    assert.ok(visionTarget, 'seeded fixture vision target mdl-vision must exist')
    assert.equal(visionTarget.name, '图文对话')
    const visionModel = visionTarget.models?.find((entry) => entry.id === 'mdl-vision')
    assert.ok(visionModel, '图文对话 target must expose its mdl-vision model descriptor')
    assert.ok(
      Array.isArray(visionModel.mimeTypes) && visionModel.mimeTypes.includes('image/png'),
      `fixture vision model must allow image/png: ${JSON.stringify(visionModel.mimeTypes)}`,
    )

    // 2. Boot the real built Studio React shell in the default light theme.
    await page.goto(`${server.baseUrl}/#/`, { waitUntil: 'domcontentloaded' })
    await page.locator('#bar').waitFor({ state: 'visible' })
    await page.locator('.new-thread').waitFor({ state: 'visible' })
    await page
      .locator('.new-thread')
      .getByRole('heading', { level: 1, name: '从哪里开始？' })
      .waitFor({ state: 'visible' })
    await page.waitForFunction(() => document.documentElement.dataset.theme === 'light')
    assert.equal(
      await page.evaluate(() => new URLSearchParams(window.location.search).get('relay.ui')),
      null,
      'must render the new Studio React UI, not the legacy V5 UI',
    )

    // Pick the seeded fixture vision target 图文对话 in the recipient picker.
    const newThreadRecipient = page.locator('.new-thread .recipient').first()
    const initialAria = (await newThreadRecipient.getAttribute('aria-label')) ?? ''
    assert.ok(initialAria.length > 0, 'new thread must expose a recipient aria-label')
    await newThreadRecipient.click()
    const picker = page.locator('.conv-pop--recipient')
    await picker.waitFor({ state: 'visible' })
    await picker.locator('input[type="search"]').fill('图文')
    const visionRow = picker.locator('.conv-recipient-row').filter({ hasText: '图文对话' }).first()
    await visionRow.waitFor({ state: 'visible' })
    const visionRowText = (await visionRow.innerText()).trim()
    assert.ok(visionRowText.includes('图文对话'), `recipient row text: ${visionRowText}`)
    await visionRow.click()
    await picker.waitFor({ state: 'hidden' })
    await page.waitForFunction(() =>
      Boolean(
        document.querySelector('.new-thread .recipient')?.getAttribute('aria-label')?.includes('图文对话'),
      ),
    )
    const selectedAria = (await newThreadRecipient.getAttribute('aria-label')) ?? ''
    assert.ok(selectedAria.includes('图文对话'), `selected target aria-label: ${selectedAria}`)
    assert.ok(!selectedAria.includes('通用对话'), `target should switch away from default chat: ${selectedAria}`)

    // Attach the PNG through the real hidden file input.
    const fileInput = page.locator('.compose.conv-compose input[type="file"]').first()
    await fileInput.setInputFiles(sourcePngPath)
    const imageChips = page.locator('.conv-ref--image')
    await imageChips.first().waitFor({ state: 'visible' })
    assert.equal(await imageChips.count(), 1, 'one pending image chip expected')
    const originalChip = imageChipFor(page, SOURCE_FILENAME).first()
    assert.equal(await originalChip.count(), 1, 'pending chip must carry the source preview label')
    assert.ok((await originalChip.innerText()).includes(SOURCE_FILENAME))
    assert.equal(await originalChip.getAttribute('data-attachment-kind'), 'image')
    assert.equal(await originalChip.getAttribute('data-attachment-state'), 'local')
    const pendingPreviewButton = page.getByRole('button', {
      name: `预览图片 ${SOURCE_FILENAME}`,
      exact: true,
    })
    await pendingPreviewButton.waitFor({ state: 'visible' })
    await page.waitForFunction(
      () => {
        const img = document.querySelector('.conv-ref--image img')
        return Boolean(img && img.complete && img.naturalWidth > 0)
      },
      null,
      { timeout: 10_000 },
    )

    // 3. Pending image preview -> annotate (pin + dragged box + note) -> add to draft.
    await pendingPreviewButton.click()
    let viewer = page.locator('dialog.conv-image-viewer[open]')
    await viewer.waitFor({ state: 'visible' })
    await waitViewerImage(page)
    await waitAnnotateReady(page)
    await viewer.locator('.conv-viewer-annotate').click()
    let overlay = viewer.locator('.conv-viewer-overlay')
    await overlay.waitFor({ state: 'visible' })
    let overlayBox = await overlay.boundingBox()
    assert.ok(
      overlayBox && overlayBox.width >= 80 && overlayBox.height >= 60,
      `annotation overlay must have a usable rect: ${JSON.stringify(overlayBox)}`,
    )

    // Single click places pin #1.
    await page.mouse.click(
      overlayBox.x + overlayBox.width * 0.28,
      overlayBox.y + overlayBox.height * 0.34,
    )
    await viewer.locator('.conv-viewer-pin').first().waitFor({ state: 'visible' })
    assert.equal(await viewer.locator('.conv-viewer-pin').count(), 1, 'click should add one numbered pin')

    // Drag places box #2.
    const dragStartX = overlayBox.x + overlayBox.width * 0.58
    const dragStartY = overlayBox.y + overlayBox.height * 0.56
    const dragEndX = overlayBox.x + overlayBox.width * 0.84
    const dragEndY = overlayBox.y + overlayBox.height * 0.82
    await page.mouse.move(dragStartX, dragStartY)
    await page.mouse.down()
    await page.mouse.move((dragStartX + dragEndX) / 2, (dragStartY + dragEndY) / 2, { steps: 4 })
    await page.mouse.move(dragEndX, dragEndY, { steps: 6 })
    await page.mouse.up()
    const committedBoxes = viewer.locator('.conv-viewer-box:not(.conv-viewer-box--draft)')
    await committedBoxes.first().waitFor({ state: 'visible' })
    assert.equal(await committedBoxes.count(), 1, 'drag should add one box mark')
    assert.equal(await viewer.locator('.conv-viewer-pin').count(), 1, 'pin must remain after drawing a box')

    const noteOne = viewer.getByLabel('第 1 个标注说明', { exact: true })
    await noteOne.waitFor({ state: 'visible' })
    await noteOne.fill(NOTE_IN_DRAFT)
    assert.equal(await noteOne.inputValue(), NOTE_IN_DRAFT)
    assert.ok((await viewer.locator('.conv-viewer-side').innerText()).includes('2 项'))

    // Screenshot: 1440 dark annotation dialog with pin, box and note.
    const annotationShot = join(shotsDir, '01-annotation-dark-1440.png')
    await page.screenshot({ path: annotationShot })

    await viewer.locator('.conv-viewer-commit').click()
    await waitViewerClosed(page)

    await page.waitForFunction(() => document.querySelectorAll('.conv-ref--image').length >= 2, null, {
      timeout: 10_000,
    })
    assert.equal(await imageChips.count(), 2, 'annotated image must be appended as a second image chip')
    const annotatedDraftChip = imageChipFor(page, ANNOTATED_FILENAME).first()
    await annotatedDraftChip.waitFor({ state: 'visible' })
    assert.equal(
      await imageChipFor(page, SOURCE_FILENAME).count(),
      1,
      'original pending image chip must remain alongside the annotated chip',
    )
    const draftChipState = await annotatedDraftChip.getAttribute('data-attachment-state')
    assert.ok(
      ['local', 'uploading', 'uploaded', 'ready'].includes(draftChipState ?? ''),
      `annotated draft chip must not be in error state: ${draftChipState}`,
    )
    // In a brand-new draft the store keeps files local until send.
    assert.equal(draftChipState, 'local', 'new-draft annotated chip stays pending local upload')
    await page.waitForFunction(
      (filename) => {
        const button = Array.from(document.querySelectorAll('button.conv-ref-thumb')).find(
          (node) => node.getAttribute('aria-label') === `预览图片 ${filename}`,
        )
        const img = button?.querySelector('img')
        return Boolean(
          img && img.complete && img.naturalWidth === 640 && img.naturalHeight === 400,
        )
      },
      ANNOTATED_FILENAME,
      { timeout: 10_000 },
    )
    await page.waitForFunction(
      (needle) => (document.querySelector('#message')?.value ?? '').includes(needle),
      '图片标注',
    )
    const draftBodyAfterAnnotate = await page.locator('#message').inputValue()
    assert.ok(
      draftBodyAfterAnnotate.includes(`图片标注（${SOURCE_FILENAME}）`),
      `draft body must carry the formatted annotation header: ${draftBodyAfterAnnotate}`,
    )
    assert.ok(draftBodyAfterAnnotate.includes(NOTE_IN_DRAFT))
    assert.ok(draftBodyAfterAnnotate.includes('1. ' + NOTE_IN_DRAFT))

    // Remove the annotated extra chip and clear the notes body for an image-only send.
    await annotatedDraftChip.locator('.conv-ref-x').click()
    await page.waitForFunction(() => document.querySelectorAll('.conv-ref--image').length === 1, null, {
      timeout: 10_000,
    })
    assert.equal(await imageChips.count(), 1)
    assert.equal(await imageChipFor(page, SOURCE_FILENAME).count(), 1)
    assert.equal(await imageChipFor(page, ANNOTATED_FILENAME).count(), 0)
    await page.locator('#message').fill('')
    await page.waitForFunction(() => document.querySelector('#message')?.value === '')

    // 4. Image-only send with empty body.
    assert.equal(await page.locator('#message').inputValue(), '')
    await page.waitForFunction(
      () => {
        const button = document.querySelector('.conv-sendbar button.send')
        return Boolean(button && !button.disabled)
      },
      null,
      { timeout: 10_000 },
    )
    await page.locator('.sendbar button.send, .conv-sendbar button.send').last().click()
    await page.waitForURL(/#\/conversations\/CNV-/, { timeout: 20_000 })
    const conversationId = new URL(page.url()).hash.split('?')[0].split('/').pop()
    assert.ok(conversationId?.startsWith('CNV-'), `unexpected conversation id: ${conversationId}`)

    const projection = await waitFor(
      async () => {
        const reply = await api('GET', `/conversations/${conversationId}`)
        if (!reply.ok) return null
        const data = reply.data
        const latest = data.studio?.latestGeneration
        if (!latest || latest.state !== 'completed' || data.studio?.activeGeneration) return null
        return data
      },
      'image-only generation completed',
      30_000,
      150,
    )
    const userItems = projection.items.filter((item) => item.sourceType === 'studio_user')
    assert.equal(userItems.length, 1, 'one user item expected after first send')
    const userItem = userItems[0]
    assert.equal(userItem.body, '', 'image-only send must persist an empty body')
    const userAttachmentIds = userItem.payload?.attachmentIds
    assert.ok(Array.isArray(userAttachmentIds), 'user item payload must expose attachmentIds')
    assert.equal(userAttachmentIds.length, 1, 'image-only user item must reference exactly one attachment')
    const sentAttachmentId = userAttachmentIds[0]
    const sentAttachment = (projection.attachments ?? []).find((entry) => entry.id === sentAttachmentId)
    assert.ok(sentAttachment, 'projection must include the sent attachment record')
    assert.equal(sentAttachment.filename, SOURCE_FILENAME)
    assert.equal(sentAttachment.mime, 'image/png')
    assert.equal(sentAttachment.state, 'attached')
    const replyItems = projection.items.filter((item) => item.sourceType === 'studio_reply')
    assert.equal(replyItems.length, 1, 'fixture reply item must exist after image-only turn')
    assert.equal(projection.studio.latestGeneration.id, replyItems[0].sourceId)
    assert.ok(
      (replyItems[0].body ?? '').includes('图文对话'),
      `fixture reply body should carry the fixture template: ${replyItems[0].body}`,
    )
    const sentAttachmentApi = ok(
      await api('GET', `/attachments/${sentAttachmentId}`),
      'fetch sent attachment record',
    ).attachment
    assert.equal(sentAttachmentApi.state, 'attached')
    assert.equal(sentAttachmentApi.conversationId, conversationId)

    // Timeline: sent image thumbnail loads, no "（空消息）", reply rendered.
    await page.locator('.conv-user').first().waitFor({ state: 'visible' })
    await waitSentImageLoaded(page, 1)
    const sentImageButton = page.locator('.conv-user-image[data-attachment-kind="image"]').first()
    assert.equal(await sentImageButton.getAttribute('aria-label'), `查看图片 ${SOURCE_FILENAME}`)
    assert.equal(await sentImageButton.getAttribute('data-attachment-id'), sentAttachmentId)
    assert.equal(await sentImageButton.locator('img').count(), 1)
    const sentUserText = await page.locator('.conv-user').first().innerText()
    assert.ok(
      !sentUserText.includes('（空消息）'),
      `image-only user message must not render （空消息）: ${sentUserText}`,
    )
    await page.waitForFunction(
      () =>
        Array.from(document.querySelectorAll('.conv-reply .conv-answer-body')).some((node) =>
          (node.textContent ?? '').includes('图文对话'),
        ),
      null,
      { timeout: 15_000 },
    )
    await page.locator('.conv-reply .conv-answer-body').first().waitFor({ state: 'visible' })
    await waitToastGone(page)

    // Screenshot: 1440 dark conversation with sent image message and reply.
    const sentShot = join(shotsDir, '02-sent-image-dark-1440.png')
    await page.screenshot({ path: sentShot })

    // 5. Sent image opens the viewer with annotate visible; close without changes.
    await sentImageButton.click()
    viewer = page.locator('dialog.conv-image-viewer[open]')
    await viewer.waitFor({ state: 'visible' })
    await waitViewerImage(page)
    await waitAnnotateReady(page)
    const viewerAnnotate = viewer.locator('.conv-viewer-annotate')
    await viewerAnnotate.waitFor({ state: 'visible' })
    assert.ok((await viewerAnnotate.innerText()).includes('标注'))
    assert.equal(
      await viewerAnnotate.getAttribute('aria-label'),
      `标注图片 ${SOURCE_FILENAME}`,
    )
    await viewer.getByRole('button', { name: '关闭图片预览', exact: true }).click()
    await waitViewerClosed(page)

    // 6. Reopen sent image, annotate with a note, add to draft -> uploads via /attachments.
    await sentImageButton.click()
    viewer = page.locator('dialog.conv-image-viewer[open]')
    await viewer.waitFor({ state: 'visible' })
    await waitViewerImage(page)
    await waitAnnotateReady(page)
    await viewer.locator('.conv-viewer-annotate').click()
    overlay = viewer.locator('.conv-viewer-overlay')
    await overlay.waitFor({ state: 'visible' })
    overlayBox = await overlay.boundingBox()
    assert.ok(overlayBox && overlayBox.width >= 80 && overlayBox.height >= 60)
    await page.mouse.click(
      overlayBox.x + overlayBox.width * 0.62,
      overlayBox.y + overlayBox.height * 0.38,
    )
    await viewer.locator('.conv-viewer-pin').first().waitFor({ state: 'visible' })
    assert.equal(await viewer.locator('.conv-viewer-pin').count(), 1)
    const sentNoteInput = viewer.getByLabel('第 1 个标注说明', { exact: true })
    await sentNoteInput.fill(NOTE_FROM_SENT)
    const annotatedUploadPromise = page.waitForResponse(
      (response) => {
        if (response.request().method() !== 'POST') return false
        return (
          new URL(response.url()).pathname === '/api/v1/attachments' && response.status() === 201
        )
      },
      { timeout: 20_000 },
    )
    await viewer.locator('.conv-viewer-commit').click()
    const annotatedUploadResponse = await annotatedUploadPromise
    const annotatedUploadPayload = await annotatedUploadResponse.json()
    const annotatedUpload = annotatedUploadPayload?.data?.attachment
    assert.ok(
      typeof annotatedUpload?.id === 'string' && annotatedUpload.id.startsWith('ATT-'),
      `annotated upload must return a server attachment id: ${JSON.stringify(annotatedUploadPayload)?.slice(0, 400)}`,
    )
    await waitViewerClosed(page)

    const annotatedConversationChip = imageChipFor(page, ANNOTATED_FILENAME).first()
    await annotatedConversationChip.waitFor({ state: 'visible' })
    assert.equal(await imageChips.count(), 1, 'conversation composer should hold only the annotated chip')
    await page.waitForFunction(
      (filename) => {
        const chip = Array.from(document.querySelectorAll('.conv-ref--image')).find((node) =>
          node.textContent?.includes(filename),
        )
        return chip?.getAttribute('data-attachment-state') === 'uploaded'
      },
      ANNOTATED_FILENAME,
      { timeout: 15_000 },
    )
    assert.equal(
      await annotatedConversationChip.getAttribute('data-attachment-state'),
      'uploaded',
    )
    assert.ok((await annotatedConversationChip.innerText()).includes('已上传'))
    await page.waitForFunction(
      (needle) => (document.querySelector('#message')?.value ?? '').includes(needle),
      '图片标注',
    )
    const bodyAfterSentAnnotate = await page.locator('#message').inputValue()
    assert.ok(bodyAfterSentAnnotate.includes(`图片标注（${SOURCE_FILENAME}）`))
    assert.ok(bodyAfterSentAnnotate.includes(NOTE_FROM_SENT))

    // Server-side proof that the annotated PNG was uploaded and differs from the source.
    const annotatedAttachmentApi = ok(
      await api('GET', `/attachments/${annotatedUpload.id}`),
      'fetch annotated attachment record',
    ).attachment
    assert.equal(annotatedAttachmentApi.conversationId, conversationId)
    assert.equal(annotatedAttachmentApi.filename, ANNOTATED_FILENAME)
    assert.equal(annotatedAttachmentApi.mime, 'image/png')
    assert.equal(annotatedAttachmentApi.state, 'ready')
    assert.notEqual(
      annotatedAttachmentApi.checksumSha256,
      sentAttachment.checksumSha256,
      'annotated PNG bytes must differ from the original source image',
    )
    const annotatedContent = await fetch(
      `${server.baseUrl}/api/v1/attachments/${annotatedUpload.id}/content`,
    )
    assert.equal(annotatedContent.status, 200)
    assert.ok(
      (annotatedContent.headers.get('content-type') ?? '').startsWith('image/png'),
      `annotated content type: ${annotatedContent.headers.get('content-type')}`,
    )
    const annotatedBytes = Buffer.from(await annotatedContent.arrayBuffer())
    assert.equal(annotatedBytes.subarray(0, 8).toString('hex'), '89504e470d0a1a0a')
    assert.equal(annotatedBytes.readUInt32BE(16), PNG_WIDTH, 'annotated PNG width')
    assert.equal(annotatedBytes.readUInt32BE(20), PNG_HEIGHT, 'annotated PNG height')

    // Remove the annotated chip to clean up.
    await annotatedConversationChip.locator('.conv-ref-x').click()
    await page.waitForFunction(() => document.querySelectorAll('.conv-ref--image').length === 0, null, {
      timeout: 10_000,
    })
    assert.equal(await imageChips.count(), 0)

    // 7. Text attachment chip + upload in the existing conversation, then remove it.
    const textUploadPromise = page.waitForResponse(
      (response) => {
        if (response.request().method() !== 'POST') return false
        return (
          new URL(response.url()).pathname === '/api/v1/attachments' && response.status() === 201
        )
      },
      { timeout: 20_000 },
    )
    await fileInput.setInputFiles(textFilePath)
    const textUploadResponse = await textUploadPromise
    const textUploadPayload = await textUploadResponse.json()
    const textUpload = textUploadPayload?.data?.attachment
    assert.ok(textUpload?.id?.startsWith('ATT-'), 'text attachment upload must return an attachment id')
    const textChip = page.locator('.conv-ref[data-attachment-kind="text"]').filter({
      hasText: TEXT_FILENAME,
    })
    await textChip.first().waitFor({ state: 'visible' })
    assert.equal(await page.locator('.conv-ref--image').count(), 0, 'text attachment must not be an image chip')
    await page.waitForFunction(
      (filename) => {
        const chip = Array.from(document.querySelectorAll('.conv-ref[data-attachment-kind="text"]')).find(
          (node) => node.textContent?.includes(filename),
        )
        return chip?.getAttribute('data-attachment-state') === 'uploaded'
      },
      TEXT_FILENAME,
      { timeout: 15_000 },
    )
    const textChipText = await textChip.first().innerText()
    assert.ok(textChipText.includes(TEXT_FILENAME))
    assert.ok(textChipText.includes('已上传'))
    const textAttachmentApi = ok(
      await api('GET', `/attachments/${textUpload.id}`),
      'fetch text attachment record',
    ).attachment
    assert.equal(textAttachmentApi.filename, TEXT_FILENAME)
    assert.equal(textAttachmentApi.mime, 'text/plain')
    assert.equal(textAttachmentApi.state, 'ready')
    assert.equal(textAttachmentApi.conversationId, conversationId)
    await textChip.first().locator('.conv-ref-x').click()
    await page.waitForFunction(() => document.querySelectorAll('.conv-ref--attachment').length === 0, null, {
      timeout: 10_000,
    })

    // Optional text follow-up: history still shows the image turn and the new reply.
    await page.locator('#message').fill('')
    await page.locator('#message').fill(FOLLOWUP_BODY)
    await page.waitForFunction(
      () => {
        const button = document.querySelector('.conv-sendbar button.send')
        return Boolean(button && !button.disabled)
      },
      null,
      { timeout: 10_000 },
    )
    await page.locator('.sendbar button.send, .conv-sendbar button.send').last().click()
    const followUpProjection = await waitFor(
      async () => {
        const reply = await api('GET', `/conversations/${conversationId}`)
        if (!reply.ok) return null
        const data = reply.data
        const replies = data.items.filter((item) => item.sourceType === 'studio_reply')
        const latest = data.studio?.latestGeneration
        if (replies.length < 2 || data.studio?.activeGeneration) return null
        if (!latest || latest.state !== 'completed') return null
        return data
      },
      'text follow-up generation completed',
      30_000,
      150,
    )
    const followUpReplies = followUpProjection.items.filter(
      (item) => item.sourceType === 'studio_reply',
    )
    assert.equal(followUpReplies.length, 2)
    assert.ok(
      (followUpReplies.at(-1).body ?? '').includes(FOLLOWUP_BODY),
      `follow-up fixture reply: ${followUpReplies.at(-1).body}`,
    )
    const followUpUsers = followUpProjection.items.filter(
      (item) => item.sourceType === 'studio_user',
    )
    assert.equal(followUpUsers.length, 2)
    assert.equal(
      followUpUsers.find((item) => item.payload?.attachmentIds?.length === 1)?.payload
        ?.attachmentIds?.[0],
      sentAttachmentId,
      'prior image turn must remain intact after follow-up',
    )
    await page.waitForFunction(
      (needle) => {
        const bodies = Array.from(document.querySelectorAll('.conv-reply .conv-answer-body'))
        return Boolean(
          bodies.length >= 2 && (bodies[bodies.length - 1]?.textContent ?? '').includes(needle),
        )
      },
      FOLLOWUP_BODY,
      { timeout: 15_000 },
    )
    assert.equal(await page.locator('.conv-user').count(), 2)
    assert.equal(await page.locator('.conv-reply .conv-answer-body').count(), 2)
    await waitSentImageLoaded(page, 1)
    await page.waitForFunction(() => document.querySelector('#message')?.value === '', null, {
      timeout: 10_000,
    })
    assert.equal(await page.locator('.conv-ref--attachment').count(), 0)

    // 8. 390px light theme: reload the conversation, verify layout and thumbnail fit.
    await page.setViewportSize({ width: 390, height: 844 })
    await page.evaluate(() => window.localStorage.setItem('matrix.studio.themeChoice', 'light'))
    await page.reload({ waitUntil: 'domcontentloaded' })
    await page.locator('#doc').waitFor({ state: 'visible' })
    await page.waitForFunction(() => document.documentElement.dataset.theme === 'light')
    await page.locator('.conv-user-image[data-attachment-kind="image"]').first().waitFor({
      state: 'visible',
    })
    await waitSentImageLoaded(page, 1)
    const narrowThumb = page.locator('.conv-user-image[data-attachment-kind="image"]').first()
    await narrowThumb.scrollIntoViewIfNeeded()
    await page.waitForTimeout(200)
    const narrowThumbBox = await narrowThumb.boundingBox()
    assert.ok(
      narrowThumbBox &&
        narrowThumbBox.x >= -1 &&
        narrowThumbBox.x + narrowThumbBox.width <= 391 &&
        narrowThumbBox.width >= 88 &&
        narrowThumbBox.height >= 88,
      `sent image thumbnail must fit inside the 390px viewport: ${JSON.stringify(narrowThumbBox)}`,
    )
    const narrowImgBox = await narrowThumb.locator('img').boundingBox()
    assert.ok(
      narrowImgBox && narrowImgBox.x >= -1 && narrowImgBox.x + narrowImgBox.width <= 391,
      `sent image <img> must fit inside the 390px viewport: ${JSON.stringify(narrowImgBox)}`,
    )
    const overflow = await page.evaluate(() => {
      const measure = (selector) => {
        const node = selector === 'html' ? document.documentElement : document.querySelector(selector)
        if (!node) return null
        const rect = node.getBoundingClientRect()
        return {
          clientWidth: node.clientWidth,
          scrollWidth: node.scrollWidth,
          x: rect.x,
          width: rect.width,
        }
      }
      return {
        innerWidth: window.innerWidth,
        html: measure('html'),
        body: measure('body'),
        desk: measure('#desk'),
        thread: measure('#thread'),
        page: measure('#page'),
        doc: measure('#doc'),
      }
    })
    assert.ok(overflow.thread, '#thread must exist')
    assert.ok(
      overflow.thread.scrollWidth <= overflow.thread.clientWidth + 1,
      `#thread overflows horizontally at 390px: ${JSON.stringify(overflow.thread)}`,
    )
    assert.ok(overflow.page, '#page must exist')
    assert.ok(
      overflow.page.scrollWidth <= overflow.page.clientWidth + 1,
      `#page overflows horizontally at 390px: ${JSON.stringify(overflow.page)}`,
    )
    assert.ok(overflow.desk, '#desk must exist')
    assert.ok(
      overflow.desk.scrollWidth <= overflow.desk.clientWidth + 1,
      `#desk overflows horizontally at 390px: ${JSON.stringify(overflow.desk)}`,
    )
    assert.ok(overflow.doc, '#doc must exist')
    assert.ok(
      overflow.doc.scrollWidth <= overflow.innerWidth + 1,
      `#doc overflows horizontally at 390px: ${JSON.stringify(overflow.doc)}`,
    )
    assert.ok(
      overflow.html.scrollWidth <= overflow.innerWidth + 1,
      `documentElement overflows horizontally at 390px: ${JSON.stringify({
        innerWidth: overflow.innerWidth,
        html: overflow.html,
        body: overflow.body,
        desk: overflow.desk,
      })}`,
    )
    assert.ok(
      !(await page.locator('.conv-user').first().innerText()).includes('（空消息）'),
      'image-only user message must still not render （空消息） after reload',
    )
    const narrowShot = join(shotsDir, '03-conversation-light-390.png')
    await page.screenshot({ path: narrowShot })

    // 9. Browser hygiene.
    assert.deepEqual(pageErrors, [], `page errors: ${pageErrors.join('\n')}`)
    assert.deepEqual(consoleErrors, [], `console errors: ${consoleErrors.join('\n')}`)
    assert.deepEqual(httpErrors, [], `unexpected HTTP errors: ${httpErrors.join('\n')}`)

    console.log(
      'STUDIO MULTIMODAL CHAT E2E PASS',
      JSON.stringify({
        conversationId,
        target: 'mdl-vision/图文对话',
        sourceAttachmentId: sentAttachmentId,
        annotatedAttachmentId: annotatedUpload.id,
        annotatedChecksumDiffers: true,
        followUpReplies: followUpReplies.length,
        screenshots: [annotationShot, sentShot, narrowShot],
        overflow390: {
          innerWidth: overflow.innerWidth,
          html: overflow.html?.scrollWidth,
          desk: overflow.desk?.scrollWidth,
          thread: overflow.thread?.scrollWidth,
          page: overflow.page?.scrollWidth,
          doc: overflow.doc?.scrollWidth,
        },
        root,
        shotsDir,
      }),
    )
  } catch (error) {
    console.error('[studio-multimodal-chat-e2e] failure:', error)
    if (page) {
      try {
        const failureShot = join(shotsDir || root || '.', 'failure.png')
        await page.screenshot({ path: failureShot, fullPage: false })
        console.error(`[studio-multimodal-chat-e2e] failure screenshot: ${failureShot}`)
        console.error(`[studio-multimodal-chat-e2e] page url: ${page.url()}`)
        const bodyText = await page
          .locator('body')
          .innerText()
          .catch(() => '')
        if (bodyText) {
          console.error(`[studio-multimodal-chat-e2e] page text (tail):\n${bodyText.slice(-2_500)}`)
        }
      } catch {
        // ignore diagnostics failure
      }
    }
    if (pageErrors.length || consoleErrors.length || httpErrors.length) {
      console.error(
        `[studio-multimodal-chat-e2e] pageErrors=${JSON.stringify(pageErrors)} consoleErrors=${JSON.stringify(
          consoleErrors,
        )} httpErrors=${JSON.stringify(httpErrors)}`,
      )
    }
    if (server?.logs) {
      try {
        const logText = readFileSync(server.logs, 'utf8')
        console.error(
          `[studio-multimodal-chat-e2e] backend log tail (${server.logs}):\n${logText.slice(-4_000)}`,
        )
      } catch {
        // ignore diagnostics failure
      }
    }
    throw error
  } finally {
    await context?.close().catch(() => {})
    await browser?.close().catch(() => {})
    if (server?.child) await stopRelay(server.child).catch(() => {})
  }
}

await main()
