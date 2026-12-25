import assert from 'node:assert/strict'
import test from 'node:test'
import {
  browserActionLabel,
  browserLivePath,
  browserScreenshotPath,
  buildBrowserActionBody,
  describeActivityEvent,
  describeRuntimeBadge,
  downloadDisplayName,
  downloadStateLabel,
  downloadStateTone,
  extractSnapshotRefs,
  filterSnapshotNodes,
  findSnapshotNode,
  flattenSnapshotNodes,
  formatActionOutcome,
  formatActor,
  formatBytes,
  isElementRef,
  liveRequestHeaders,
  localPreviewOriginOf,
  mapClientPointToViewport,
  normalizeActionOutcome,
  normalizeActivityList,
  normalizeAnnotation,
  normalizeBrowserAddress,
  normalizeBrowserView,
  normalizeDownloadList,
  normalizeProfile,
  normalizeRecordsResult,
  normalizeRuntimeStatus,
  normalizeSnapshot,
  screenshotRequestHeaders,
  summarizeDownloads,
} from '../src/studio/browser/workspaceBrowserModel.ts'

function node(ref, role, name, extra = {}) {
  return {
    ref,
    role,
    name,
    value: null,
    description: null,
    bounds: null,
    disabled: false,
    checked: null,
    focused: false,
    children: [],
    ...extra,
  }
}

test('normalizeBrowserView unwraps envelope fields and computes safe defaults', () => {
  const view = normalizeBrowserView({
    browser: {
      browserId: 'BRW-1',
      pageRevision: '4',
      snapshotRevision: 7,
      title: 'Stripe Dashboard',
      url: 'https://dashboard.stripe.com',
      loading: true,
      state: 'open',
      canGoBack: true,
      viewport: { width: '1440', height: 900 },
      tabs: [
        {
          tabId: 'TAB-1',
          title: 'Stripe',
          url: 'https://dashboard.stripe.com',
          active: true,
          loading: false,
          canGoBack: true,
          canGoForward: false,
          annotationsCount: 2,
        },
        { tab_id: 'TAB-2', url: 'about:blank', active: false },
      ],
      active_tab_id: 'TAB-1',
      profile: { mode: 'persistent', scope: 'workspace', key: 'SPC-1', persistent: true, keepOnClose: true, retained: true },
      workspace_id: 'SPC-1',
      project_id: 'PRJ-1',
      runtime_kind: 'system',
      runtime_version: '131.0',
      last_actor: 'agent:AGS-9',
      annotations: [{ id: 'ANN-1', tabId: 'TAB-1', body: '检查回调按钮', selectedRef: '@e12' }],
    },
  })
  assert.equal(view.browserId, 'BRW-1')
  assert.equal(view.pageRevision, 4)
  assert.equal(view.snapshotRevision, 7)
  assert.equal(view.title, 'Stripe Dashboard')
  assert.equal(view.loading, true)
  assert.equal(view.state, 'open')
  assert.deepEqual(view.viewport, { width: 1440, height: 900 })
  assert.equal(view.activeTabId, 'TAB-1')
  assert.equal(view.tabs.length, 2)
  assert.equal(view.tabs[0].annotationsCount, 2)
  assert.equal(view.tabs[1].tabId, 'TAB-2')
  assert.equal(view.tabs[1].url, 'about:blank')
  assert.equal(view.profile.mode, 'persistent')
  assert.equal(view.profile.scope, 'workspace')
  assert.equal(view.profile.keepOnClose, true)
  assert.equal(view.profile.retained, true)
  assert.equal(view.workspaceId, 'SPC-1')
  assert.equal(view.spaceId, 'SPC-1')
  assert.equal(view.projectId, 'PRJ-1')
  assert.equal(view.runtimeKind, 'system')
  assert.equal(view.runtime, 'system')
  assert.equal(view.runtimeVersion, '131.0')
  assert.equal(view.lastActor, 'agent:AGS-9')
  assert.equal(view.annotationsCount, 1)
  assert.equal(view.annotations[0].selectedRef, '@e12')

  const minimal = normalizeBrowserView({ browserId: 'BRW-2', state: 'closed', tabs: [] })
  assert.equal(minimal.state, 'closed')
  assert.equal(minimal.runtimeKind, 'managed')
  assert.deepEqual(minimal.viewport, { width: 1280, height: 800 })
  assert.equal(minimal.activeTabId, null)
  assert.equal(minimal.profile.mode, 'ephemeral')
  assert.equal(minimal.profile.persistent, false)
  assert.equal(minimal.annotationsCount, 0)
})

test('normalizeBrowserView falls back to active tab and tolerates malformed fields', () => {
  const view = normalizeBrowserView({
    browserId: 'BRW-3',
    state: 'weird',
    tabs: [{ tabId: 'T1', active: true, title: 123 }],
    annotationsCount: 'not-a-number',
  })
  assert.equal(view.state, 'open')
  assert.equal(view.activeTabId, 'T1')
  assert.equal(view.tabs[0].title, '')
  assert.equal(view.annotationsCount, 0)
})

test('normalizeActionOutcome reads {browser,result,snapshot} and direct views', () => {
  const outcome = normalizeActionOutcome({
    browser: { browserId: 'BRW-1', pageRevision: 3, state: 'open', tabs: [] },
    result: { value: { ok: true }, type: 'object' },
    snapshot: {
      tabId: 'TAB-1',
      snapshotRevision: 8,
      truncated: true,
      nextDepth: 14,
      nodes: [
        node('@e1', 'button', '保存', { focused: true, checked: 'mixed', bounds: { x: 1, y: 2, width: 30, height: 12 } }),
      ],
      annotations: [{ id: 'ANN-9', tabId: 'TAB-1', body: '注意' }],
    },
  })
  assert.equal(outcome.browser.pageRevision, 3)
  assert.deepEqual(outcome.result, { value: { ok: true }, type: 'object' })
  assert.equal(outcome.snapshot.snapshotRevision, 8)
  assert.equal(outcome.snapshot.truncated, true)
  assert.equal(outcome.snapshot.nextDepth, 14)
  assert.equal(outcome.snapshot.nodes[0].ref, '@e1')
  assert.equal(outcome.snapshot.nodes[0].checked, 'mixed')
  assert.equal(outcome.snapshot.nodes[0].bounds.width, 30)
  assert.equal(outcome.snapshot.annotations.length, 1)

  const direct = normalizeActionOutcome({ browserId: 'BRW-9', pageRevision: 5, state: 'open', tabs: [] })
  assert.equal(direct.browser.browserId, 'BRW-9')
  assert.equal('result' in direct, false)
  assert.equal('snapshot' in direct, false)
})

test('normalizeSnapshot tolerates wrappers and invalid bounds', () => {
  const snap = normalizeSnapshot({
    snapshot: {
      tabId: 'TAB-1',
      snapshotRevision: '3',
      truncated: false,
      nodes: [node('@e1', 'textbox', '邮箱', { bounds: { x: 0, y: 0, width: 'bad' } })],
    },
  })
  assert.equal(snap.snapshotRevision, 3)
  assert.equal(snap.nodes[0].bounds, null)
  assert.equal(findSnapshotNode(snap.nodes, '@e1').role, 'textbox')
  assert.equal(findSnapshotNode(snap.nodes, '@e404'), null)
  assert.equal(findSnapshotNode(snap.nodes, null), null)
})

test('snapshot flatten/extract/filter preserve depth order and parent refs', () => {
  const d = node('@e4', 'button', '提交订单', { value: null, description: 'primary action' })
  const b = node('@e2', 'textbox', '邮箱', { value: 'a@b.c' })
  const c = node('@e3', 'group', '表单', { children: [d] })
  const a = node('@e1', 'form', '登录表单', { children: [b, c] })
  const tree = [a]

  const flat = flattenSnapshotNodes(tree)
  assert.deepEqual(flat.map((entry) => entry.node.ref), ['@e1', '@e2', '@e3', '@e4'])
  assert.deepEqual(flat.map((entry) => entry.depth), [0, 1, 1, 2])
  assert.equal(flat[0].parentRef, null)
  assert.equal(flat[1].parentRef, '@e1')
  assert.equal(flat[3].parentRef, '@e3')
  assert.deepEqual(extractSnapshotRefs(tree), ['@e1', '@e2', '@e3', '@e4'])
  assert.equal(flattenSnapshotNodes([]).length, 0)

  assert.deepEqual(filterSnapshotNodes(tree, '').map((e) => e.node.ref), ['@e1', '@e2', '@e3', '@e4'])
  assert.deepEqual(filterSnapshotNodes(tree, '  ').length, 4)
  assert.deepEqual(filterSnapshotNodes(tree, 'button').map((e) => e.node.ref), ['@e4'])
  assert.deepEqual(filterSnapshotNodes(tree, '提交订单').map((e) => e.node.ref), ['@e4'])
  assert.deepEqual(filterSnapshotNodes(tree, '@E2').map((e) => e.node.ref), ['@e2'])
  assert.deepEqual(filterSnapshotNodes(tree, 'a@b.c').map((e) => e.node.ref), ['@e2'])
  assert.deepEqual(filterSnapshotNodes(tree, 'primary').map((e) => e.node.ref), ['@e4'])
  assert.deepEqual(filterSnapshotNodes(tree, 'missing').length, 0)
})

test('isElementRef accepts backend @eN shape only', () => {
  assert.equal(isElementRef('@e1'), true)
  assert.equal(isElementRef('@e1234567'), true)
  assert.equal(isElementRef(' @e12 '), true)
  assert.equal(isElementRef('e12'), false)
  assert.equal(isElementRef('@e0x1'), false)
  assert.equal(isElementRef('@e12345678'), false)
  assert.equal(isElementRef(''), false)
  assert.equal(isElementRef(null), false)
  assert.equal(isElementRef(12), false)
})

test('mapClientPointToViewport scales, clamps and rounds reliably', () => {
  const rect = { left: 100, top: 50, width: 640, height: 400 }
  const viewport = { width: 1280, height: 800 }
  assert.deepEqual(mapClientPointToViewport(420, 250, rect, viewport), { x: 640, y: 400 })
  assert.deepEqual(mapClientPointToViewport(100, 50, rect, viewport), { x: 0, y: 0 })
  assert.deepEqual(mapClientPointToViewport(740, 450, rect, viewport), { x: 1279, y: 799 })
  assert.deepEqual(mapClientPointToViewport(10, 10, rect, viewport), { x: 0, y: 0 })
  assert.deepEqual(mapClientPointToViewport(9999, 9999, rect, viewport), { x: 1279, y: 799 })
  assert.deepEqual(
    mapClientPointToViewport(150, 100, { left: 0, top: 0, width: 300, height: 200 }, { width: 1000, height: 500 }),
    { x: 500, y: 250 },
  )
  assert.deepEqual(
    mapClientPointToViewport(1, 1, { left: 0, top: 0, width: 3, height: 3 }, { width: 100, height: 100 }),
    { x: 33.33, y: 33.33 },
  )
  assert.equal(mapClientPointToViewport(1, 1, { left: 0, top: 0, width: 0, height: 10 }, viewport), null)
  assert.equal(mapClientPointToViewport(1, 1, rect, { width: 0, height: 800 }), null)
  assert.equal(mapClientPointToViewport(Number.NaN, 1, rect, viewport), null)
})

test('buildBrowserActionBody stamps revisions without mutating the payload', () => {
  const click = { action: 'click', elementRef: '@e12' }
  const body = buildBrowserActionBody(click, { pageRevision: 5, snapshotRevision: 9 })
  assert.deepEqual(body, { action: 'click', elementRef: '@e12', pageRevision: 5, snapshotRevision: 9 })
  assert.deepEqual(click, { action: 'click', elementRef: '@e12' })

  const evalBody = buildBrowserActionBody(
    { action: 'eval', expression: '1 + 1' },
    { pageRevision: 5, snapshotRevision: 9 },
  )
  assert.deepEqual(evalBody, { action: 'eval', expression: '1 + 1', pageRevision: 5 })

  const explicit = buildBrowserActionBody(
    { action: 'fill', elementRef: '@e2', value: 'hello', pageRevision: 99, snapshotRevision: 3 },
    { pageRevision: 5, snapshotRevision: 9 },
  )
  assert.equal(explicit.pageRevision, 99)
  assert.equal(explicit.snapshotRevision, 3)

  const noSnapshot = buildBrowserActionBody(
    { action: 'click', elementRef: '@e2' },
    { pageRevision: 5, snapshotRevision: null },
  )
  assert.equal('snapshotRevision' in noSnapshot, false)
})

test('live/screenshot request paths and headers follow browser API conventions', () => {
  assert.equal(browserLivePath('BRW-1'), '/studio/browsers/BRW-1/live')
  assert.equal(browserLivePath('BRW 1/2', { since: 0 }), '/studio/browsers/BRW%201%2F2/live')
  assert.equal(browserLivePath('BRW-1', { since: 42.9 }), '/studio/browsers/BRW-1/live?since=42')
  assert.equal(browserLivePath('BRW-1', { since: -3 }), '/studio/browsers/BRW-1/live')
  assert.equal(browserScreenshotPath('BRW 1'), '/studio/browsers/BRW%201/screenshot')

  assert.deepEqual(liveRequestHeaders(), { Accept: 'image/jpeg, image/png, */*' })
  assert.deepEqual(liveRequestHeaders({ etag: '"abc"', token: 'tok' }), {
    Accept: 'image/jpeg, image/png, */*',
    'If-None-Match': '"abc"',
    Authorization: 'Bearer tok',
  })
  assert.deepEqual(liveRequestHeaders({ etag: '', token: '' }), { Accept: 'image/jpeg, image/png, */*' })
  assert.deepEqual(screenshotRequestHeaders('tok'), { Accept: 'image/png', Authorization: 'Bearer tok' })
  assert.deepEqual(screenshotRequestHeaders(null), { Accept: 'image/png' })
})

test('describeRuntimeBadge distinguishes managed, override, system fallback and unavailable', () => {
  const managed = describeRuntimeBadge(
    {
      available: true,
      kind: 'managed',
      version: '131.0.6778.85',
      source: 'bundled',
      executablePath: 'C:/relay/chromium/chrome.exe',
      degraded: false,
      reason: null,
      remediation: null,
      managed: true,
    },
    { runtimeKind: 'managed', runtimeVersion: '131.0.6778.85' },
  )
  assert.equal(managed.kind, 'managed')
  assert.equal(managed.tone, 'ok')
  assert.match(managed.label, /托管 Chromium 131\.0\.6778\.85/)

  const cached = describeRuntimeBadge({
    available: true,
    kind: 'download',
    version: '132.0',
    source: 'cache',
    managed: true,
  })
  assert.equal(cached.kind, 'managed')
  assert.match(cached.label, /下载缓存/)

  const override = describeRuntimeBadge({
    available: true,
    kind: 'managed',
    version: '133.0',
    source: 'env',
    executablePath: '/opt/chromium',
    managed: true,
  })
  assert.equal(override.kind, 'override')
  assert.equal(override.tone, 'info')
  assert.match(override.label, /显式覆盖/)
  assert.match(override.detail, /\/opt\/chromium/)

  const systemByRuntime = describeRuntimeBadge({
    available: true,
    kind: 'system',
    version: '131.0',
    source: 'system',
    degraded: true,
    managed: false,
  })
  assert.equal(systemByRuntime.kind, 'system')
  assert.equal(systemByRuntime.tone, 'warn')
  assert.match(systemByRuntime.label, /系统浏览器降级/)

  const systemByBrowser = describeRuntimeBadge(null, { runtimeKind: 'system', runtimeVersion: '130.0' })
  assert.equal(systemByBrowser.kind, 'system')
  assert.match(systemByBrowser.label, /130\.0/)

  const unavailable = describeRuntimeBadge({
    available: false,
    kind: 'none',
    source: 'none',
    reason: 'manifest missing',
    remediation: '运行 npm run fetch:chromium',
    managed: false,
  })
  assert.equal(unavailable.kind, 'unavailable')
  assert.equal(unavailable.tone, 'danger')
  assert.equal(unavailable.detail, '运行 npm run fetch:chromium')

  const unknown = describeRuntimeBadge(undefined, null)
  assert.equal(unknown.kind, 'unknown')
  assert.equal(unknown.tone, 'muted')
})

test('normalizeRuntimeStatus, records, profiles and annotations are defensive', () => {
  const runtime = normalizeRuntimeStatus({
    runtime: {
      available: true,
      kind: 'download',
      version: '132.1',
      source: 'cache',
      degraded: false,
      reason: null,
      remediation: null,
      executable_path: '/cache/chrome',
      executable_name: 'chrome',
      checkedAt: '2026-12-25T10:00:00.000Z',
    },
  })
  assert.equal(runtime.available, true)
  assert.equal(runtime.managed, true)
  assert.equal(runtime.executablePath, '/cache/chrome')
  assert.equal(runtime.executableName, 'chrome')

  const records = normalizeRecordsResult({
    records: [
      { seq: 1, kind: 'console', level: 'error', text: 'boom', timestamp: 't1' },
      {
        seq: '2',
        kind: 'network',
        url: 'https://example.com/api',
        method: 'POST',
        status: 500,
        failed: true,
        error_text: 'server error',
        resourceType: 'fetch',
        durationMs: '12.4',
      },
    ],
    nextAfter: '2',
    latestSeq: 2,
    dropped: 1,
  })
  assert.equal(records.records.length, 2)
  assert.equal(records.records[0].kind, 'console')
  assert.equal(records.records[0].level, 'error')
  assert.equal(records.records[1].kind, 'network')
  assert.equal(records.records[1].seq, 2)
  assert.equal(records.records[1].status, 500)
  assert.equal(records.records[1].errorText, 'server error')
  assert.equal(records.records[1].durationMs, 12.4)
  assert.equal(records.nextAfter, 2)
  assert.equal(records.dropped, 1)

  const annotation = normalizeAnnotation({ annotation: { id: 'ANN-1', body: '检查', selected_ref: '@e3', created_by: 'agent:AGS-1' } })
  assert.equal(annotation.id, 'ANN-1')
  assert.equal(annotation.selectedRef, '@e3')
  assert.equal(annotation.createdBy, 'agent:AGS-1')

  const profile = normalizeProfile({
    profile: { id: 'BPF-1', name: '工作区登录态', scope: 'workspace', scopeId: 'SPC-1', persistent: true },
  })
  assert.equal(profile.id, 'BPF-1')
  assert.equal(profile.name, '工作区登录态')
  assert.equal(profile.scope, 'workspace')
})

test('activity normalization and descriptions cover session/tab/annotation events', () => {
  const events = normalizeActivityList({
    items: [
      {
        id: 3,
        type: 'studio.browser.session',
        browser_id: 'BRW-1',
        payload: { action: 'action', browserAction: 'fill', actor: 'agent:AGS-2', pageRevision: 4, snapshotRevision: 2 },
        createdAt: '2026-12-25T10:00:03.000Z',
      },
      {
        id: 2,
        type: 'studio.browser.tab',
        payload: { action: 'newTab', tabId: 'TAB-2', tabCount: 2, actor: 'operator' },
        createdAt: '2026-12-25T10:00:02.000Z',
      },
      {
        id: 1,
        type: 'studio.browser.annotation',
        payload: { action: 'created', annotationId: 'ANN-1', selectedRef: '@e4', bodyPreview: '按钮无响应', createdBy: 'agent:AGS-2' },
        createdAt: '2026-12-25T10:00:01.000Z',
      },
    ],
  })
  assert.equal(events.length, 3)
  assert.equal(events[0].browserId, 'BRW-1')
  assert.equal(events[0].workspaceId, null)

  const actionDesc = describeActivityEvent(events[0])
  assert.equal(actionDesc.title, '动作：填充')
  assert.equal(actionDesc.actor, 'agent:AGS-2')
  assert.match(actionDesc.detail, /pageRevision 4/)
  assert.match(actionDesc.detail, /snapshotRevision 2/)

  const tabDesc = describeActivityEvent(events[1])
  assert.equal(tabDesc.title, '新建标签')
  assert.equal(tabDesc.actor, 'operator')
  assert.match(tabDesc.detail, /TAB-2/)

  const annDesc = describeActivityEvent(events[2])
  assert.equal(annDesc.title, '添加标注')
  assert.match(annDesc.detail, /@e4/)
  assert.match(annDesc.detail, /按钮无响应/)

  const closed = describeActivityEvent({
    id: 4,
    type: 'studio.browser.session',
    workspaceId: null,
    sessionId: null,
    browserId: null,
    payload: { action: 'closed', keepProfile: true, actor: 'operator' },
    createdAt: '',
  })
  assert.equal(closed.title, '浏览器会话已关闭')
  assert.match(closed.detail, /保留/)

  const cleared = describeActivityEvent({
    id: 5,
    type: 'studio.browser.session',
    workspaceId: null,
    sessionId: null,
    browserId: null,
    payload: { action: 'profile-cleared' },
    createdAt: '',
  })
  assert.equal(cleared.title, '已清除 Profile 数据')

  const deleted = describeActivityEvent({
    id: 6,
    type: 'studio.browser.annotation',
    workspaceId: null,
    sessionId: null,
    browserId: null,
    payload: { action: 'deleted', annotationId: 'ANN-9', createdBy: 'operator' },
    createdAt: '',
  })
  assert.equal(deleted.title, '删除标注')
  assert.match(deleted.detail, /ANN-9/)

  assert.deepEqual(normalizeActivityList([{ id: 1, type: 'studio.browser.tab' }]).length, 1)
  assert.deepEqual(normalizeActivityList({ items: null }).length, 0)
})

test('address normalization and local preview gating mirror backend policy hints', () => {
  assert.equal(normalizeBrowserAddress(''), 'about:blank')
  assert.equal(normalizeBrowserAddress('about:blank'), 'about:blank')
  assert.equal(normalizeBrowserAddress('example.com'), 'https://example.com')
  assert.equal(normalizeBrowserAddress('//example.com/a'), 'https://example.com/a')
  assert.equal(normalizeBrowserAddress('localhost:5173/app'), 'http://localhost:5173/app')
  assert.equal(normalizeBrowserAddress('127.0.0.1:3000'), 'http://127.0.0.1:3000')
  assert.equal(normalizeBrowserAddress('https://example.com'), 'https://example.com')
  assert.equal(normalizeBrowserAddress('javascript:alert(1)'), 'javascript:alert(1)')

  assert.equal(localPreviewOriginOf('http://localhost:5173/app'), 'http://localhost:5173')
  assert.equal(localPreviewOriginOf('127.0.0.1:3000'), 'http://127.0.0.1:3000')
  assert.equal(localPreviewOriginOf('http://[::1]:5173'), 'http://[::1]:5173')
  assert.equal(localPreviewOriginOf('http://localhost:4080'), null)
  assert.equal(localPreviewOriginOf('https://example.com'), null)
  assert.equal(localPreviewOriginOf('http://user:secret@localhost:5173'), null)
  assert.equal(localPreviewOriginOf('about:blank'), null)
})

test('formatActor, labels and action outcomes are human readable', () => {
  assert.equal(formatActor(null), '—')
  assert.equal(formatActor('operator'), '操作员')
  assert.equal(formatActor('agent:AGS-7'), 'Agent AGS-7')
  assert.equal(formatActor('agent:'), 'Agent')
  assert.equal(formatActor('custom'), 'custom')
  assert.equal(browserActionLabel('fill'), '填充')
  assert.equal(browserActionLabel('eval'), '执行脚本')
  assert.equal(browserActionLabel('unknownAction'), 'unknownAction')

  assert.equal(formatActionOutcome('eval', { value: 'Example', type: 'string' }), '[string] Example')
  assert.equal(formatActionOutcome('eval', { value: null, type: 'undefined' }), '[undefined] null')
  assert.equal(formatActionOutcome('get', { what: 'text', value: 'Hello' }), 'text: Hello')
  assert.equal(formatActionOutcome('is', { what: 'visible', value: true }), 'visible: true')
  assert.equal(formatActionOutcome('eval', { value: { a: 1 }, type: 'object' }), '[object] {\n  "a": 1\n}')
  assert.equal(formatActionOutcome('click', undefined), '（无返回值）')
  assert.equal(formatActionOutcome('click', null), 'null')
})

test('normalizeDownloadList unwraps fields and validates download states', () => {
  const items = normalizeDownloadList({
    items: [
      {
        id: 'DLD-1',
        browser_id: 'BRW-1',
        tab_id: 'TAB-1',
        url: 'https://example.com/files/report.pdf',
        suggested_file_name: 'report.pdf',
        suggestedFilename: 'report.pdf',
        target_path: null,
        state: 'pending',
        bytes: null,
        created_at: '2026-12-25T10:00:00.000Z',
        updated_at: '2026-12-25T10:00:01.000Z',
      },
      {
        download: {
          id: 'DLD-2',
          browserId: 'BRW-1',
          url: 'https://example.com/export.csv',
          suggestedFilename: 'export.csv',
          targetPath: 'F:/data/browser-downloads/BRW-1/export.csv',
          state: 'completed',
          bytes: '2048',
          createdAt: '2026-12-25T10:01:00.000Z',
        },
      },
      { id: 'DLD-3', state: 'bogus', url: '', bytes: 'nope' },
      { state: 'pending' },
    ],
  })
  assert.equal(items.length, 3)
  assert.equal(items[0].id, 'DLD-1')
  assert.equal(items[0].browserId, 'BRW-1')
  assert.equal(items[0].tabId, 'TAB-1')
  assert.equal(items[0].state, 'pending')
  assert.equal(items[0].bytes, null)
  assert.equal(items[0].suggestedFilename, 'report.pdf')
  assert.equal(items[0].updatedAt, '2026-12-25T10:00:01.000Z')

  assert.equal(items[1].id, 'DLD-2')
  assert.equal(items[1].state, 'completed')
  assert.equal(items[1].bytes, 2048)
  assert.equal(items[1].targetPath, 'F:/data/browser-downloads/BRW-1/export.csv')
  assert.equal(items[1].updatedAt, '2026-12-25T10:01:00.000Z')

  assert.equal(items[2].state, 'failed')
  assert.equal(items[2].bytes, null)
  assert.equal(items[2].tabId, null)
  assert.deepEqual(normalizeDownloadList([{ id: 'DLD-4', state: 'approved' }]).map((d) => d.state), ['approved'])
  assert.deepEqual(normalizeDownloadList({ items: null }), [])
})

test('download labels, tones, display names and byte formatting are stable', () => {
  assert.equal(downloadStateLabel('pending'), '进行中')
  assert.equal(downloadStateLabel('approved'), '已批准')
  assert.equal(downloadStateLabel('completed'), '已完成')
  assert.equal(downloadStateLabel('canceled'), '已取消')
  assert.equal(downloadStateLabel('failed'), '失败')
  assert.equal(downloadStateTone('completed'), 'ok')
  assert.equal(downloadStateTone('pending'), 'info')
  assert.equal(downloadStateTone('approved'), 'info')
  assert.equal(downloadStateTone('canceled'), 'muted')
  assert.equal(downloadStateTone('failed'), 'danger')

  assert.equal(
    downloadDisplayName({
      id: 'DLD-1',
      browserId: 'BRW-1',
      tabId: null,
      url: 'https://example.com/files/report.pdf',
      suggestedFilename: 'report.pdf',
      targetPath: null,
      state: 'pending',
      bytes: null,
      createdAt: '',
      updatedAt: '',
    }),
    'report.pdf',
  )
  assert.equal(
    downloadDisplayName({
      id: 'DLD-2',
      browserId: 'BRW-1',
      tabId: null,
      url: 'https://example.com/files/%E6%8A%A5%E5%91%8A.csv?token=1',
      suggestedFilename: null,
      targetPath: null,
      state: 'pending',
      bytes: null,
      createdAt: '',
      updatedAt: '',
    }),
    '报告.csv',
  )
  assert.equal(
    downloadDisplayName({
      id: 'DLD-3',
      browserId: 'BRW-1',
      tabId: null,
      url: 'not a url',
      suggestedFilename: '   ',
      targetPath: null,
      state: 'failed',
      bytes: null,
      createdAt: '',
      updatedAt: '',
    }),
    'DLD-3',
  )

  assert.equal(formatBytes(null), '—')
  assert.equal(formatBytes(undefined), '—')
  assert.equal(formatBytes(-1), '—')
  assert.equal(formatBytes(0), '0 B')
  assert.equal(formatBytes(512), '512 B')
  assert.equal(formatBytes(1024), '1 KiB')
  assert.equal(formatBytes(1536), '1.5 KiB')
  assert.equal(formatBytes(120 * 1024), '120 KiB')
  assert.equal(formatBytes(2.5 * 1024 * 1024), '2.5 MiB')
  assert.equal(formatBytes(5 * 1024 ** 3), '5 GiB')
})

test('summarizeDownloads counts states and completed bytes', () => {
  const base = {
    browserId: 'BRW-1',
    tabId: null,
    url: 'https://example.com/a',
    suggestedFilename: 'a',
    targetPath: null,
    createdAt: '',
    updatedAt: '',
  }
  const summary = summarizeDownloads([
    { ...base, id: '1', state: 'pending', bytes: 100 },
    { ...base, id: '2', state: 'approved', bytes: 50 },
    { ...base, id: '3', state: 'completed', bytes: 1024 },
    { ...base, id: '4', state: 'completed', bytes: 2048 },
    { ...base, id: '5', state: 'completed', bytes: null },
    { ...base, id: '6', state: 'canceled', bytes: 10 },
    { ...base, id: '7', state: 'failed', bytes: null },
  ])
  assert.equal(summary.total, 7)
  assert.equal(summary.pending, 1)
  assert.equal(summary.approved, 1)
  assert.equal(summary.completed, 3)
  assert.equal(summary.canceled, 1)
  assert.equal(summary.failed, 1)
  assert.equal(summary.active, 2)
  assert.equal(summary.completedBytes, 3072)
  assert.deepEqual(summarizeDownloads([]), {
    total: 0,
    pending: 0,
    approved: 0,
    completed: 0,
    canceled: 0,
    failed: 0,
    active: 0,
    completedBytes: 0,
  })
})

test('describeActivityEvent summarizes download events', () => {
  const started = describeActivityEvent({
    id: 10,
    type: 'studio.browser.download',
    workspaceId: null,
    sessionId: null,
    browserId: 'BRW-1',
    payload: { action: 'started', suggestedFilename: 'report.pdf', state: 'pending' },
    createdAt: '',
  })
  assert.equal(started.title, '下载开始')
  assert.match(started.detail, /report\.pdf/)
  const completed = describeActivityEvent({
    id: 11,
    type: 'studio.browser.download',
    workspaceId: null,
    sessionId: null,
    browserId: 'BRW-1',
    payload: { action: 'completed', suggestedFilename: 'report.pdf', bytes: 2048, state: 'completed' },
    createdAt: '',
  })
  assert.equal(completed.title, '下载完成')
  assert.match(completed.detail, /2 KiB/)
  const failed = describeActivityEvent({
    id: 12,
    type: 'studio.browser.download',
    workspaceId: null,
    sessionId: null,
    browserId: 'BRW-1',
    payload: { action: 'failed', suggestedFilename: 'missing.bin' },
    createdAt: '',
  })
  assert.equal(failed.title, '下载失败')
})
