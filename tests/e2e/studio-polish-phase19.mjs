// Nineteenth desktop polish pass: keep model-source labels compact in the
// composer and reply header, align reply metadata in narrow panes, preserve
// the full permission short label under long model names, and verify search.
//
// Run after `npm run build`:
//   node tests/e2e/studio-polish-phase19.mjs
import assert from 'node:assert/strict'
import { existsSync, mkdirSync } from 'node:fs'
import path from 'node:path'
import {
  apiFactory,
  launchBrowser,
  makeRepo,
  makeRoot,
  ok,
  removeRoot,
  startRelay,
  stopRelay,
} from '../ui/lib/harness.mjs'

if (!existsSync(path.join('frontend', 'dist', 'index.html'))) {
  console.error('frontend/dist is missing. Run `npm run build` first.')
  process.exit(2)
}

const root = makeRoot('relay-ui')
const artifactDir = path.resolve('artifacts/desktop')
mkdirSync(artifactDir, { recursive: true })

let server = null
let browser = null
let context = null
const errors = []

async function skipBoot(page) {
  const boot = page.locator('.studio-boot')
  if (await boot.isVisible().catch(() => false)) {
    await boot.getByRole('button', { name: /跳过启动序列/ }).click()
  }
  await page.locator('#bar').waitFor({ state: 'visible' })
  await boot.waitFor({ state: 'detached' }).catch(() => undefined)
}

async function selectTarget(page, query, source) {
  await page.locator('.conv-recipient').first().click()
  const picker = page.locator('.conv-pop--recipient')
  await picker.waitFor({ state: 'visible' })
  await picker.locator('input[type="search"]').fill(query)
  const row = picker
    .locator(`.conv-recipient-row[data-source="${source}"]`)
    .filter({ hasText: query })
    .first()
  await row.waitFor({ state: 'visible' })
  await row.click()
  await picker.waitFor({ state: 'hidden' })
  await page.waitForFunction(
    (expected) =>
      document.querySelector('.conv-recipient .conv-source-badge')?.getAttribute('data-source') ===
      expected,
    source,
  )
}

async function recipientSnapshot(page) {
  return page.evaluate(() => {
    const pack = (element) => {
      if (!element) return null
      const box = element.getBoundingClientRect()
      return {
        text: element.textContent?.trim() ?? '',
        title: element.getAttribute('title') ?? '',
        left: box.left,
        top: box.top,
        right: box.right,
        bottom: box.bottom,
        width: box.width,
        height: box.height,
        scrollWidth: element.scrollWidth,
        clientWidth: element.clientWidth,
      }
    }
    const recipient = document.querySelector('.conv-recipient')
    const composer = document.querySelector('.conv-compose')
    const label = recipient?.querySelector(':scope > .ellipsis') ?? null
    const badge = recipient?.querySelector(':scope > .conv-source-badge') ?? null
    return {
      viewportWidth: innerWidth,
      scrollWidth: document.documentElement.scrollWidth,
      composer: pack(composer),
      recipient: pack(recipient),
      label: pack(label),
      badge: {
        ...pack(badge),
        source: badge?.getAttribute('data-source') ?? '',
      },
    }
  })
}

function assertRecipientFits(snapshot, label) {
  assert.ok(snapshot.recipient && snapshot.label && snapshot.badge, `${label}: recipient parts missing`)
  assert.ok(
    snapshot.scrollWidth <= snapshot.viewportWidth,
    `${label}: horizontal overflow ${snapshot.scrollWidth} > ${snapshot.viewportWidth}`,
  )
  assert.ok(
    snapshot.recipient.left >= snapshot.composer.left - 1 &&
      snapshot.recipient.right <= snapshot.composer.right + 1,
    `${label}: recipient escaped the composer`,
  )
  assert.ok(
    snapshot.label.right <= snapshot.badge.left + 1,
    `${label}: model label overlaps the source badge`,
  )
  assert.ok(
    snapshot.badge.right <= snapshot.recipient.right + 1,
    `${label}: source badge escaped the recipient`,
  )
  assert.ok(
    snapshot.badge.scrollWidth <= snapshot.badge.clientWidth + 1,
    `${label}: source badge is truncated: ${snapshot.badge.text}`,
  )
}

async function replySnapshot(page) {
  return page.evaluate(() => {
    const pack = (element) => {
      if (!element) return null
      const box = element.getBoundingClientRect()
      return {
        className: element.className?.toString() ?? element.tagName,
        text: element.textContent?.trim() ?? '',
        title: element.getAttribute('title') ?? '',
        left: box.left,
        top: box.top,
        right: box.right,
        bottom: box.bottom,
        width: box.width,
        height: box.height,
        scrollWidth: element.scrollWidth,
        clientWidth: element.clientWidth,
      }
    }
    const replies = Array.from(document.querySelectorAll('.conv-reply'))
    const reply = replies[replies.length - 1] ?? null
    const author = reply?.querySelector(':scope > .author') ?? null
    const children = author
      ? Array.from(author.children)
          .filter((element) => {
            const style = getComputedStyle(element)
            const box = element.getBoundingClientRect()
            return style.display !== 'none' && box.width > 0 && box.height > 0
          })
          .map(pack)
      : []
    const overlaps = []
    for (let index = 0; index < children.length; index += 1) {
      for (let other = index + 1; other < children.length; other += 1) {
        const a = children[index]
        const b = children[other]
        const overlapX = Math.min(a.right, b.right) - Math.max(a.left, b.left)
        const overlapY = Math.min(a.bottom, b.bottom) - Math.max(a.top, b.top)
        if (overlapX > 1 && overlapY > 1) overlaps.push({ a: a.text, b: b.text, overlapX, overlapY })
      }
    }
    const name = reply?.querySelector('.conv-author-name') ?? null
    const meta = reply?.querySelector('.conv-author-meta') ?? null
    const source = reply?.querySelector('.conv-reply-source') ?? null
    const time = reply?.querySelector('.author time') ?? null
    const recipient = document.querySelector('.conv-recipient')
    const badge = recipient?.querySelector('.conv-source-badge') ?? null
    const perm = document.querySelector('.conv-perm-chip')
    const permFull = perm?.querySelector('.conv-perm-full') ?? null
    const permShort = perm?.querySelector('.conv-perm-short') ?? null
    return {
      viewportWidth: innerWidth,
      scrollWidth: document.documentElement.scrollWidth,
      author: pack(author),
      children,
      overlaps,
      name: pack(name),
      meta: pack(meta),
      source: {
        ...pack(source),
        dataSource: source?.getAttribute('data-source') ?? '',
      },
      time: pack(time),
      recipient: pack(recipient),
      badge: {
        ...pack(badge),
        dataSource: badge?.getAttribute('data-source') ?? '',
      },
      permission: {
        ...pack(perm),
        innerText: perm?.innerText?.trim() ?? '',
        fullDisplay: permFull ? getComputedStyle(permFull).display : '',
        shortDisplay: permShort ? getComputedStyle(permShort).display : '',
        shortText: permShort?.textContent?.trim() ?? '',
      },
    }
  })
}

function assertReplyLayout(snapshot, width, providerName) {
  assert.ok(snapshot.author, `${width}: reply author header missing`)
  assert.ok(snapshot.source.left > 0, `${width}: reply source label missing`)
  assert.equal(snapshot.source.text, '真实', `${width}: reply source must use the compact label`)
  assert.equal(snapshot.source.dataSource, 'real', `${width}: reply source type changed`)
  assert.match(snapshot.source.title, new RegExp(providerName.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')))
  assert.match(snapshot.source.title, /PHASE19MODEL/)
  assert.match(snapshot.meta.title, /PHASE19MODEL/)
  assert.deepEqual(snapshot.overlaps, [], `${width}: reply header children overlap`)
  assert.ok(
    snapshot.scrollWidth <= snapshot.viewportWidth,
    `${width}: conversation has horizontal overflow`,
  )
  for (const child of snapshot.children) {
    assert.ok(
      child.left >= snapshot.author.left - 1 &&
        child.right <= snapshot.author.right + 1 &&
        child.top >= snapshot.author.top - 1 &&
        child.bottom <= snapshot.author.bottom + 1,
      `${width}: reply header child escaped its row: ${JSON.stringify(child)}`,
    )
  }
  assert.ok(
    Math.abs(snapshot.author.right - snapshot.time.right) <= 2,
    `${width}: timestamp must align to the right edge`,
  )
  assert.equal(snapshot.badge.text, '真实', `${width}: composer badge must be compact`)
  assert.equal(snapshot.badge.dataSource, 'real', `${width}: composer badge source changed`)
  assert.ok(
    snapshot.badge.scrollWidth <= snapshot.badge.clientWidth + 1,
    `${width}: compact composer badge is truncated`,
  )
  assert.ok(
    snapshot.permission.right <= snapshot.recipient.left + 1,
    `${width}: permission chip overlaps the model selector`,
  )
  assert.ok(
    snapshot.permission.scrollWidth <= snapshot.permission.clientWidth + 1,
    `${width}: permission label is truncated`,
  )

  if (width >= 1024) {
    assert.ok(snapshot.author.height <= 30, `${width}: desktop reply header should stay on one line`)
    assert.ok(
      Math.abs(snapshot.meta.top - snapshot.name.top) <= 4,
      `${width}: desktop model metadata should stay beside the author`,
    )
    assert.equal(snapshot.permission.innerText, '询问批准')
    assert.notEqual(snapshot.permission.fullDisplay, 'none')
    assert.equal(snapshot.permission.shortDisplay, 'none')
  } else {
    assert.ok(
      snapshot.author.height <= 54,
      `${width}: narrow reply header should collapse to two tidy rows`,
    )
    assert.ok(
      snapshot.meta.top >= snapshot.name.bottom - 1,
      `${width}: model metadata should move below the author name`,
    )
    assert.ok(
      Math.abs(snapshot.meta.left - snapshot.name.left) <= 2,
      `${width}: model metadata should align with the author name`,
    )
    assert.equal(snapshot.permission.innerText, '询问')
    assert.equal(snapshot.permission.fullDisplay, 'none')
    assert.notEqual(snapshot.permission.shortDisplay, 'none')
    assert.equal(snapshot.permission.shortText, '询问')
    assert.ok(snapshot.permission.width >= 60, `${width}: short permission label is squeezed`)
  }
}

async function searchSnapshot(page) {
  return page.evaluate(() => {
    const bar = document.querySelector('.conv-search-bar')
    if (!bar) return null
    const pack = (element) => {
      const box = element.getBoundingClientRect()
      const style = getComputedStyle(element)
      return {
        tag: element.tagName,
        className: element.className?.toString() ?? '',
        left: box.left,
        top: box.top,
        right: box.right,
        bottom: box.bottom,
        width: box.width,
        height: box.height,
        visible: style.display !== 'none' && style.visibility !== 'hidden' && box.width > 0,
      }
    }
    const children = Array.from(bar.children).map(pack).filter((item) => item.visible)
    const overlaps = []
    for (let index = 0; index < children.length; index += 1) {
      for (let other = index + 1; other < children.length; other += 1) {
        const a = children[index]
        const b = children[other]
        const overlapX = Math.min(a.right, b.right) - Math.max(a.left, b.left)
        const overlapY = Math.min(a.bottom, b.bottom) - Math.max(a.top, b.top)
        if (overlapX > 1 && overlapY > 1) overlaps.push({ a: a.className, b: b.className })
      }
    }
    return {
      viewportWidth: innerWidth,
      scrollWidth: document.documentElement.scrollWidth,
      bar: pack(bar),
      children,
      overlaps,
      inputWidth: bar.querySelector('.conv-search-input')?.getBoundingClientRect().width ?? 0,
      countText: bar.querySelector('.conv-search-count')?.textContent?.trim() ?? '',
    }
  })
}

async function main() {
  server = await startRelay({ root, demoCatalog: true, fakeHarnesses: true })
  const api = apiFactory(server)
  ok(
    await api('POST', '/projects', {
      code: 'PHASE19LONGCODE',
      name: 'PHASE19 超长项目名称用于检查窄窗文本布局和来源信息',
      path: makeRepo(root, 'PHASE19'),
      allowedHarnesses: ['PI'],
    }),
    'create phase 19 project',
  )
  const providerName = 'PHASE19 超长供应商名称用于验证来源徽标'
  const provider = ok(
    await api('POST', '/studio/providers', {
      name: providerName,
      protocol: 'openai-compatible',
      endpoint: 'http://127.0.0.1:1/v1',
    }),
    'create phase 19 provider',
  ).item
  ok(
    await api('POST', '/studio/models', {
      providerId: provider.id,
      code: 'phase19-long-model',
      name: 'PHASE19MODEL 超长模型名称用于验证对话头部和模型选择器',
      contextWindow: 32768,
      vision: false,
      reasoning: false,
    }),
    'create phase 19 long model',
  )

  browser = await launchBrowser(false)
  context = await browser.newContext({
    viewport: { width: 1440, height: 960 },
    colorScheme: 'light',
  })
  const page = await context.newPage()
  page.setDefaultTimeout(25_000)
  page.on('pageerror', (error) => errors.push(`pageerror: ${error}`))
  page.on('console', (message) => {
    if (message.type() !== 'error') return
    if (/Failed to load resource/i.test(message.text())) return
    errors.push(`console: ${message.text()}`)
  })

  await page.goto(`${server.baseUrl}/#/`, { waitUntil: 'domcontentloaded' })
  await skipBoot(page)
  await page.locator('.conv-project-bar').waitFor({ state: 'visible' })

  // 1. The OpenCode Go badge keeps its provider name and is not clipped at 390.
  await selectTarget(page, 'DeepSeek V4.1 Flash', 'opencode-go')
  await page.setViewportSize({ width: 390, height: 844 })
  await page.waitForTimeout(120)
  let recipient = await recipientSnapshot(page)
  assertRecipientFits(recipient, 'OpenCode Go 390')
  assert.match(recipient.badge.text, /OpenCode Go/)
  assert.match(recipient.badge.title, /云端生成/)
  await page.screenshot({ path: path.join(artifactDir, 'polish-phase19-opencode-go-390.png') })

  // 2. A long real provider uses the compact badge label while keeping the
  //    full provider name in the hover title.
  await page.setViewportSize({ width: 1440, height: 960 })
  await selectTarget(page, 'PHASE19MODEL', 'real')
  for (const width of [1440, 1024, 390]) {
    await page.setViewportSize({ width, height: width === 390 ? 844 : 720 })
    await page.waitForTimeout(100)
    recipient = await recipientSnapshot(page)
    assertRecipientFits(recipient, `new long model ${width}`)
    assert.equal(recipient.badge.text, '真实')
    assert.match(recipient.badge.title, new RegExp(providerName))
  }
  await page.screenshot({ path: path.join(artifactDir, 'polish-phase19-new-390.png') })

  // 3. Send to the unreachable provider to obtain a real failed reply whose
  //    header and composer can be measured in every supported width.
  await page.locator('#message').fill('PHASE19 检查回复头部、来源徽标与权限短标签')
  await page.locator('.conv-sendbar .send').click()
  await page.waitForURL(/#\/conversations\/CNV-/)
  await page.locator('.conv-reply').first().waitFor({ state: 'visible', timeout: 20_000 })
  await page.locator('.conv-reply-note').first().waitFor({ state: 'visible' }).catch(() => undefined)

  for (const width of [1440, 1024, 390]) {
    await page.setViewportSize({ width, height: width === 390 ? 844 : 720 })
    await page.waitForTimeout(120)
    const snapshot = await replySnapshot(page)
    assertReplyLayout(snapshot, width, providerName)
    if (width === 1440) {
      await page.screenshot({ path: path.join(artifactDir, 'polish-phase19-reply-1440.png') })
    }
    if (width === 390) {
      await page.screenshot({ path: path.join(artifactDir, 'polish-phase19-reply-390.png') })
    }
  }

  // 4. In-conversation search stays usable at 390 without squeezing the input
  //    into a few pixels or overlapping its navigation controls.
  await page.keyboard.press('Control+f')
  await page.locator('.conv-search-input').waitFor({ state: 'visible' })
  await page.locator('.conv-search-input').fill('PHASE19')
  await page.waitForTimeout(100)
  const search = await searchSnapshot(page)
  assert.ok(search, 'conversation search bar missing')
  assert.ok(search.inputWidth >= 150, `search input is too narrow: ${search.inputWidth}`)
  assert.deepEqual(search.overlaps, [], 'search bar controls overlap')
  assert.ok(search.bar.left >= -1 && search.bar.right <= search.viewportWidth + 1)
  assert.ok(search.scrollWidth <= search.viewportWidth, 'search bar causes horizontal overflow')
  for (const child of search.children) {
    assert.ok(
      child.left >= search.bar.left - 1 && child.right <= search.bar.right + 1,
      `search control escaped the bar: ${JSON.stringify(child)}`,
    )
  }
  assert.match(search.countText, /\d+\s*\/\s*\d+/)
  await page.screenshot({ path: path.join(artifactDir, 'polish-phase19-search-390.png') })
  await page.keyboard.press('Escape')
  await page.locator('.conv-search-bar').waitFor({ state: 'detached' })

  // 5. The compact header remains identical in dark mode.
  await page.evaluate(() => window.localStorage.setItem('matrix.studio.themeChoice', 'dark'))
  await page.reload({ waitUntil: 'domcontentloaded' })
  await skipBoot(page)
  await page.waitForFunction(() => document.documentElement.dataset.theme === 'dark')
  await page.locator('.conv-reply').first().waitFor({ state: 'visible' })
  await page.waitForTimeout(120)
  const dark = await replySnapshot(page)
  assertReplyLayout(dark, 390, providerName)
  await page.screenshot({ path: path.join(artifactDir, 'polish-phase19-reply-dark-390.png') })

  // 6. OpenCode Go keeps the author identity visible once and replaces the
  //    repeated provider tag with the compact source label "云端".
  await selectTarget(page, 'DeepSeek V4.1 Flash', 'opencode-go')
  await page.locator('#message').fill('PHASE19 OpenCode Go 回复来源紧凑标签')
  await page.locator('.conv-sendbar .send').click()
  const goSource = page.locator('.conv-reply-source[data-source="opencode-go"]').last()
  await goSource.waitFor({ state: 'visible', timeout: 20_000 })
  await page.waitForFunction(
    () => !document.querySelector('.conv-genbar--active') && document.querySelectorAll('.conv-reply-note').length >= 2,
    null,
    { timeout: 20_000 },
  )
  const goReply = await replySnapshot(page)
  assert.equal(goReply.source.text, '云端')
  assert.equal(goReply.source.dataSource, 'opencode-go')
  assert.match(goReply.source.title, /OpenCode Go/)
  assert.match(goReply.source.title, /本机登录/)
  assert.match(goReply.source.title, /云端生成/)
  assert.deepEqual(goReply.overlaps, [], 'OpenCode Go reply header children overlap')
  assert.ok(goReply.author.height <= 54, 'OpenCode Go reply header should stay on two narrow rows')
  assert.ok(goReply.scrollWidth <= goReply.viewportWidth, 'OpenCode Go reply causes horizontal overflow')
  assert.equal(goReply.badge.text, 'OpenCode Go')
  assert.ok(
    goReply.badge.scrollWidth <= goReply.badge.clientWidth + 1,
    'OpenCode Go composer badge is truncated',
  )
  await page.screenshot({ path: path.join(artifactDir, 'polish-phase19-opencode-go-reply-390.png') })

  assert.deepEqual(errors, [])
  console.log(
    'STUDIO_POLISH_PHASE19_PASS ' +
      JSON.stringify({
        widths: [1440, 1024, 390],
        searchCount: search.countText,
        screenshots: [
          'polish-phase19-opencode-go-390.png',
          'polish-phase19-new-390.png',
          'polish-phase19-reply-1440.png',
          'polish-phase19-reply-390.png',
          'polish-phase19-search-390.png',
          'polish-phase19-reply-dark-390.png',
          'polish-phase19-opencode-go-reply-390.png',
        ],
      }),
  )
}

main()
  .catch((error) => {
    console.error('[studio-polish-phase19] FAILED:', error)
    if (errors.length) console.error('[studio-polish-phase19] page errors:', JSON.stringify(errors))
    process.exitCode = 1
  })
  .finally(async () => {
    try {
      await context?.close()
    } catch {
      // ignore cleanup failures
    }
    try {
      await browser?.close()
    } catch {
      // ignore cleanup failures
    }
    try {
      if (server) await stopRelay(server.child)
    } catch (error) {
      console.error('[studio-polish-phase19] cleanup warning:', error)
    }
    try {
      removeRoot(root)
    } catch (error) {
      console.error('[studio-polish-phase19] cleanup warning:', error)
    }
  })
