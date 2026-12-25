import test from 'node:test'
import assert from 'node:assert/strict'
import { parseJson, runCli, startMockServer } from './helpers.mjs'

function assertNoSecrets(result, secrets) {
  for (const secret of secrets) {
    assert.ok(!result.stdout.includes(secret), `stdout 泄露敏感值: ${secret}`)
    assert.ok(!result.stderr.includes(secret), `stderr 泄露敏感值: ${secret}`)
  }
}

function assertWriteIdempotency(mock) {
  const keys = []
  for (const request of mock.requests) {
    if (['POST', 'PATCH', 'DELETE', 'PUT'].includes(request.method)) {
      const key = request.headers['idempotency-key']
      assert.ok(
        typeof key === 'string' && key.length > 0,
        `${request.method} ${request.path} 缺少 Idempotency-Key`,
      )
      keys.push(key)
    } else {
      assert.equal(
        request.headers['idempotency-key'],
        undefined,
        `GET ${request.path} 不应携带 Idempotency-Key`,
      )
    }
  }
  assert.equal(new Set(keys).size, keys.length, '每个写请求都应生成新的 Idempotency-Key')
}

function storageArea(action) {
  if (action === 'storageLocalGet' || action === 'storageLocalSet' || action === 'storageLocalClear') {
    return 'local'
  }
  if (
    action === 'storageSessionGet' ||
    action === 'storageSessionSet' ||
    action === 'storageSessionClear'
  ) {
    return 'session'
  }
  return null
}

async function startBrowserMock() {
  return startMockServer((request) => {
    const url = request.path
    const method = request.method
    if (method === 'GET' && url === '/api/v1/studio/browsers/BRW-1') {
      return {
        data: {
          browser: {
            browserId: 'BRW-1',
            state: 'open',
            viewport: { width: 1280, height: 800 },
            activeTabId: 'TAB-1',
            tabs: [{ tabId: 'TAB-1', active: true, title: 'Demo', url: 'https://example.com' }],
          },
        },
      }
    }
    if (method === 'GET' && url === '/api/v1/studio/agent-control/browser') {
      return {
        data: { items: [{ browserId: 'BRW-7', state: 'open', title: 'Agent Browser' }] },
      }
    }
    if (method === 'GET' && url === '/api/v1/studio/agent-control/browser/BRW-7') {
      return {
        data: {
          browser: {
            browserId: 'BRW-7',
            state: 'open',
            viewport: { width: 1024, height: 768 },
            activeTabId: 'TAB-7',
            tabs: [{ tabId: 'TAB-7', active: true, title: 'Agent', url: 'https://example.com' }],
          },
        },
      }
    }
    if (method === 'GET' && url === '/api/v1/studio/browsers/BRW-1/downloads') {
      return {
        data: {
          items: [
            {
              id: 'DL-1',
              browserId: 'BRW-1',
              tabId: 'TAB-1',
              url: 'https://example.com/report.pdf',
              suggestedFilename: 'report.pdf',
              targetPath: 'C:\\secret\\downloads\\report.pdf',
              state: 'completed',
              bytes: 1234,
              createdAt: '2026-12-25T00:00:00.000Z',
              updatedAt: '2026-12-25T00:00:01.000Z',
            },
          ],
        },
      }
    }
    if (method === 'GET' && url === '/api/v1/studio/agent-control/browser/BRW-7/downloads') {
      return { data: { items: [] } }
    }
    if (
      method === 'POST' &&
      (url === '/api/v1/studio/browsers/BRW-1/actions' ||
        url === '/api/v1/studio/agent-control/browser/BRW-7/actions')
    ) {
      const action = request.body?.action
      const browserId = url.includes('/agent-control/') ? 'BRW-7' : 'BRW-1'
      const area = storageArea(action)
      let result = { ok: true }
      if (action === 'storageLocalGet' || action === 'storageSessionGet') {
        result = { area, key: request.body.key, found: true, value: 'stored-value', truncated: false }
      } else if (action === 'storageLocalSet' || action === 'storageSessionSet') {
        result = {
          area,
          key: request.body.key,
          stored: true,
          bytes: Buffer.byteLength(
            typeof request.body.value === 'string'
              ? request.body.value
              : JSON.stringify(request.body.value),
            'utf8',
          ),
        }
      } else if (action === 'storageLocalClear' || action === 'storageSessionClear') {
        result = { area, cleared: true }
      }
      return {
        data: {
          browser: { browserId, state: 'open' },
          action,
          result,
        },
      }
    }
    return { status: 404, error: { code: 'RESOURCE_NOT_FOUND', message: `not found: ${method} ${url}` } }
  })
}

test('browser P1 operator commands map to actions/routes and keep idempotency headers fresh', async (t) => {
  const token = 'browser-p1-operator-secret'
  const mock = await startBrowserMock()
  t.after(() => mock.close())
  const env = { MATRIX_API_TOKEN: token, MATRIX_API_BASE: mock.url }
  const run = async (args) => {
    const result = await runCli(args, { env })
    assertNoSecrets(result, [token])
    return result
  }
  const lastRequest = () => mock.requests.at(-1)
  const lastPostBody = () => {
    const request = [...mock.requests].reverse().find((item) => item.method === 'POST')
    assert.ok(request, '应存在 POST 请求')
    return request.body
  }

  // downloads: GET .../downloads (no Idempotency-Key), human hides targetPath.
  let result = await run(['browser', 'downloads', '--browser', 'BRW-1', '--json'])
  assert.equal(result.code, 0, result.stderr)
  assert.equal(lastRequest().method, 'GET')
  assert.equal(lastRequest().path, '/api/v1/studio/browsers/BRW-1/downloads')
  let data = parseJson(result.stdout).data
  assert.equal(data.browserId, 'BRW-1')
  assert.equal(data.items.length, 1)
  assert.equal(data.items[0].suggestedFilename, 'report.pdf')
  const downloadsHuman = await run(['browser', 'downloads', '--browser', 'BRW-1'])
  assert.equal(downloadsHuman.code, 0, downloadsHuman.stderr)
  assert.match(downloadsHuman.stdout, /report\.pdf/)
  assert.match(downloadsHuman.stdout, /completed/)
  assert.ok(!downloadsHuman.stdout.includes('C:\\secret'))

  // offline on|off
  result = await run(['browser', 'offline', 'on', '--browser', 'BRW-1', '--json'])
  assert.equal(result.code, 0, result.stderr)
  assert.deepEqual(lastPostBody(), { action: 'setOffline', offline: true })
  data = parseJson(result.stdout).data
  assert.equal(data.action, 'setOffline')
  assert.equal(data.offline, true)
  result = await run(['browser', 'offline', 'off', '--browser', 'BRW-1', '--json'])
  assert.equal(result.code, 0, result.stderr)
  assert.deepEqual(lastPostBody(), { action: 'setOffline', offline: false })
  const offlineHuman = await run(['browser', 'offline', 'off', '--browser', 'BRW-1'])
  assert.equal(offlineHuman.code, 0, offlineHuman.stderr)
  assert.match(offlineHuman.stdout, /关闭/)
  assert.equal((await run(['browser', 'offline', 'maybe', '--browser', 'BRW-1'])).code, 2)

  // headers set/clear; human output must not echo header values.
  result = await run([
    'browser',
    'headers',
    'set',
    'Authorization: Bearer supersecret',
    'X-Test: one:two',
    '--browser',
    'BRW-1',
    '--json',
  ])
  assert.equal(result.code, 0, result.stderr)
  assert.deepEqual(lastPostBody(), {
    action: 'setHeaders',
    headers: { Authorization: 'Bearer supersecret', 'X-Test': 'one:two' },
  })
  const headersHuman = await run([
    'browser',
    'headers',
    'set',
    'X-Api-Key: topsecret',
    '--browser',
    'BRW-1',
  ])
  assert.equal(headersHuman.code, 0, headersHuman.stderr)
  assert.match(headersHuman.stdout, /X-Api-Key/)
  assert.ok(!headersHuman.stdout.includes('topsecret'))
  result = await run(['browser', 'headers', 'clear', '--browser', 'BRW-1', '--json'])
  assert.equal(result.code, 0, result.stderr)
  assert.deepEqual(lastPostBody(), { action: 'setHeaders', headers: {} })
  const clearHuman = await run(['browser', 'headers', 'clear', '--browser', 'BRW-1'])
  assert.equal(clearHuman.code, 0, clearHuman.stderr)
  assert.match(clearHuman.stdout, /清除/)
  assert.equal(
    (await run(['browser', 'headers', 'set', 'NoColon', '--browser', 'BRW-1'])).code,
    2,
  )
  assert.equal(
    (await run(['browser', 'headers', 'set', 'Bad Name: x', '--browser', 'BRW-1'])).code,
    2,
  )

  // media
  result = await run([
    'browser',
    'media',
    '--color-scheme',
    'dark',
    '--reduced-motion',
    'reduce',
    '--browser',
    'BRW-1',
    '--json',
  ])
  assert.equal(result.code, 0, result.stderr)
  assert.deepEqual(lastPostBody(), {
    action: 'setMedia',
    colorScheme: 'dark',
    reducedMotion: 'reduce',
  })
  result = await run([
    'browser',
    'media',
    '--color-scheme',
    'no-preference',
    '--browser',
    'BRW-1',
    '--json',
  ])
  assert.equal(result.code, 0, result.stderr)
  assert.deepEqual(lastPostBody(), { action: 'setMedia', colorScheme: 'no-preference' })
  assert.equal(
    (await run(['browser', 'media', '--color-scheme', 'blue', '--browser', 'BRW-1'])).code,
    2,
  )
  assert.equal((await run(['browser', 'media', '--browser', 'BRW-1'])).code, 2)

  // storage get/set/clear with JSON-if-valid value parsing.
  result = await run([
    'browser',
    'storage',
    'set',
    '--area',
    'local',
    '--key',
    'theme',
    '--value',
    '{"dark":true}',
    '--browser',
    'BRW-1',
    '--json',
  ])
  assert.equal(result.code, 0, result.stderr)
  assert.deepEqual(lastPostBody(), {
    action: 'storageLocalSet',
    key: 'theme',
    value: { dark: true },
  })
  data = parseJson(result.stdout).data
  assert.equal(data.action, 'storageLocalSet')
  assert.equal(data.area, 'local')
  assert.equal(data.operation, 'set')
  assert.deepEqual(data.value, { dark: true })

  result = await run([
    'browser',
    'storage',
    'set',
    '--area',
    'session',
    '--key',
    'flag',
    '--value',
    'true',
    '--browser',
    'BRW-1',
    '--json',
  ])
  assert.equal(result.code, 0, result.stderr)
  assert.deepEqual(lastPostBody(), { action: 'storageSessionSet', key: 'flag', value: true })

  result = await run([
    'browser',
    'storage',
    'set',
    '--area',
    'local',
    '--key',
    'raw',
    '--value',
    'plain-text',
    '--browser',
    'BRW-1',
    '--json',
  ])
  assert.equal(result.code, 0, result.stderr)
  assert.deepEqual(lastPostBody(), {
    action: 'storageLocalSet',
    key: 'raw',
    value: 'plain-text',
  })

  result = await run([
    'browser',
    'storage',
    'get',
    '--area',
    'local',
    '--key',
    'theme',
    '--browser',
    'BRW-1',
    '--json',
  ])
  assert.equal(result.code, 0, result.stderr)
  assert.deepEqual(lastPostBody(), { action: 'storageLocalGet', key: 'theme' })
  data = parseJson(result.stdout).data
  assert.equal(data.result.found, true)
  assert.equal(data.result.value, 'stored-value')
  const storageHuman = await run([
    'browser',
    'storage',
    'get',
    '--area',
    'local',
    '--key',
    'theme',
    '--browser',
    'BRW-1',
  ])
  assert.equal(storageHuman.code, 0, storageHuman.stderr)
  assert.match(storageHuman.stdout, /stored-value/)

  result = await run([
    'browser',
    'storage',
    'clear',
    '--area',
    'session',
    '--browser',
    'BRW-1',
    '--json',
  ])
  assert.equal(result.code, 0, result.stderr)
  assert.deepEqual(lastPostBody(), { action: 'storageSessionClear' })
  const storageClearHuman = await run([
    'browser',
    'storage',
    'clear',
    '--area',
    'local',
    '--browser',
    'BRW-1',
  ])
  assert.equal(storageClearHuman.code, 0, storageClearHuman.stderr)
  assert.match(storageClearHuman.stdout, /清空/)
  assert.equal(
    (await run(['browser', 'storage', 'get', '--area', 'cookie', '--key', 'k', '--browser', 'BRW-1']))
      .code,
    2,
  )
  assert.equal(
    (await run(['browser', 'storage', 'get', '--area', 'local', '--browser', 'BRW-1'])).code,
    2,
  )
  assert.equal(
    (await run(['browser', 'storage', 'set', '--area', 'local', '--key', 'k', '--browser', 'BRW-1']))
      .code,
    2,
  )

  // device set / clear
  result = await run([
    'browser',
    'device',
    'set',
    '--width',
    '390',
    '--height',
    '844',
    '--scale',
    '2',
    '--mobile',
    '--touch',
    '--user-agent',
    'Agent/1.0',
    '--browser',
    'BRW-1',
    '--json',
  ])
  assert.equal(result.code, 0, result.stderr)
  assert.deepEqual(lastPostBody(), {
    action: 'setDevice',
    width: 390,
    height: 844,
    deviceScaleFactor: 2,
    isMobile: true,
    hasTouch: true,
    userAgent: 'Agent/1.0',
  })
  result = await run([
    'browser',
    'device',
    'set',
    '--width',
    '800',
    '--height',
    '600',
    '--mobile=false',
    '--touch=false',
    '--browser',
    'BRW-1',
    '--json',
  ])
  assert.equal(result.code, 0, result.stderr)
  assert.deepEqual(lastPostBody(), {
    action: 'setDevice',
    width: 800,
    height: 600,
    isMobile: false,
    hasTouch: false,
  })
  const beforeClear = mock.requests.length
  result = await run(['browser', 'device', 'clear', '--browser', 'BRW-1', '--json'])
  assert.equal(result.code, 0, result.stderr)
  const clearRequests = mock.requests.slice(beforeClear)
  assert.equal(clearRequests.length, 2)
  assert.equal(clearRequests[0].method, 'GET')
  assert.equal(clearRequests[0].path, '/api/v1/studio/browsers/BRW-1')
  assert.equal(clearRequests[1].method, 'POST')
  assert.deepEqual(clearRequests[1].body, {
    action: 'setDevice',
    width: 1280,
    height: 800,
    deviceScaleFactor: 1,
    isMobile: false,
    hasTouch: false,
    userAgent: '',
  })
  data = parseJson(result.stdout).data
  assert.equal(data.reset, true)
  const deviceClearHuman = await run(['browser', 'device', 'clear', '--browser', 'BRW-1'])
  assert.equal(deviceClearHuman.code, 0, deviceClearHuman.stderr)
  assert.match(deviceClearHuman.stdout, /重置/)
  assert.equal(
    (await run(['browser', 'device', 'set', '--width', '390', '--browser', 'BRW-1'])).code,
    2,
  )
  assert.equal(
    (
      await run([
        'browser',
        'device',
        'set',
        '--width',
        '390',
        '--height',
        '844',
        '--scale',
        '9',
        '--browser',
        'BRW-1',
      ])
    ).code,
    2,
  )
  assert.equal((await run(['browser', 'device', 'clear', '--width', '800', '--browser', 'BRW-1'])).code, 2)

  assertWriteIdempotency(mock)
})

test('browser P1 commands preserve agent-mode agent-control route selection', async (t) => {
  const agentToken = 'browser-p1-agent-token-secret'
  const operatorToken = 'browser-p1-operator-token-secret'
  const mock = await startBrowserMock()
  t.after(() => mock.close())
  const env = {
    MATRIX_AGENT_SESSION_ID: 'AGS-1',
    MATRIX_AGENT_TOKEN: agentToken,
    MATRIX_STUDIO_URL: mock.url,
  }
  const run = async (args) => {
    const result = await runCli(args, { env })
    assertNoSecrets(result, [agentToken, operatorToken])
    return result
  }
  const lastRequest = () => mock.requests.at(-1)

  // downloads auto-selects the workspace browser via agent-control route.
  let result = await run(['browser', 'downloads', '--json'])
  assert.equal(result.code, 0, result.stderr)
  assert.deepEqual(
    mock.requests.slice(-2).map((request) => request.path),
    [
      '/api/v1/studio/agent-control/browser',
      '/api/v1/studio/agent-control/browser/BRW-7/downloads',
    ],
  )
  let data = parseJson(result.stdout).data
  assert.equal(data.browserId, 'BRW-7')
  assert.deepEqual(data.items, [])
  assert.equal(mock.requests[0].headers.authorization, `Bearer ${agentToken}`)

  // Actions use agent-control route with fresh idempotency keys.
  result = await run(['browser', 'headers', 'set', 'X-Agent: 1', '--json'])
  assert.equal(result.code, 0, result.stderr)
  let request = lastRequest()
  assert.equal(request.method, 'POST')
  assert.equal(request.path, '/api/v1/studio/agent-control/browser/BRW-7/actions')
  assert.deepEqual(request.body, { action: 'setHeaders', headers: { 'X-Agent': '1' } })
  assert.equal(request.headers.authorization, `Bearer ${agentToken}`)
  const firstActionKey = request.headers['idempotency-key']
  assert.ok(firstActionKey)

  result = await run([
    'browser',
    'storage',
    'set',
    '--area',
    'session',
    '--key',
    'token',
    '--value',
    '{"nested":[1,2]}',
    '--json',
  ])
  assert.equal(result.code, 0, result.stderr)
  request = lastRequest()
  assert.equal(request.path, '/api/v1/studio/agent-control/browser/BRW-7/actions')
  assert.deepEqual(request.body, {
    action: 'storageSessionSet',
    key: 'token',
    value: { nested: [1, 2] },
  })
  assert.notEqual(request.headers['idempotency-key'], firstActionKey)

  // device clear in agent mode reads agent-control browser details for viewport.
  const beforeClear = mock.requests.length
  result = await run(['browser', 'device', 'clear', '--json'])
  assert.equal(result.code, 0, result.stderr)
  const clearRequests = mock.requests.slice(beforeClear)
  assert.deepEqual(
    clearRequests.map((item) => `${item.method} ${item.path}`),
    [
      'GET /api/v1/studio/agent-control/browser',
      'GET /api/v1/studio/agent-control/browser/BRW-7',
      'POST /api/v1/studio/agent-control/browser/BRW-7/actions',
    ],
  )
  assert.deepEqual(clearRequests[2].body, {
    action: 'setDevice',
    width: 1024,
    height: 768,
    deviceScaleFactor: 1,
    isMobile: false,
    hasTouch: false,
    userAgent: '',
  })

  // No operator browser route was touched while in agent mode.
  for (const item of mock.requests) {
    assert.ok(
      item.path.startsWith('/api/v1/studio/agent-control/browser'),
      `agent 模式不应访问 operator 路由：${item.method} ${item.path}`,
    )
  }

  // Explicit --token switches back to operator route selection.
  result = await run([
    'browser',
    'offline',
    'on',
    '--browser',
    'BRW-1',
    '--base-url',
    mock.url,
    '--token',
    operatorToken,
    '--json',
  ])
  assert.equal(result.code, 0, result.stderr)
  request = lastRequest()
  assert.equal(request.path, '/api/v1/studio/browsers/BRW-1/actions')
  assert.equal(request.headers.authorization, `Bearer ${operatorToken}`)
  assert.deepEqual(request.body, { action: 'setOffline', offline: true })

  assertWriteIdempotency(mock)
})
