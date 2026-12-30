import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { createServer } from 'node:http'
import test from 'node:test'
import { deriveAgentToken } from '../src/auth.js'
import { decodeBatch } from '../src/system-one/adapter.js'
import { initialSettings, type Profile } from '../src/system-one/config.js'
import { probeBatch, routeAdvice, routeBatches, type RouteInput } from '../src/system-one/policy.js'
import { assessQuality, qualityBatch } from '../src/system-one/task-quality.js'
import { createTestApp, makeTempDir } from './helper.js'

const settingsPath = '/api/v1/studio/settings/system-one'
const previewPath = '/api/v1/studio/system-one/preview'
const local = initialSettings.profiles[0]!
const fixture = {
  model: 'laya-rl-agent',
  routing: { model: 'multilingual' },
  answers: {
    choice: { type: 'choice', choice: 'inspect', probabilities: { inspect: 0.95, modify: 0.05, unknown: 0 } },
    score: {
      type: 'score',
      score: 0.1,
      legend: { 0: '只读调查', 1: '可恢复的本机改动', 2: '改变外部系统状态' },
      probabilities: { 0: 0.9, 1: 0.1, 2: 0 },
    },
    binary: { type: 'noul', noul: 0.9 },
  },
}

test('quality reviews distinguish missing evidence, concrete records, uncertainty and failed execution', () => {
  const sessionToken = 'mst_' + randomUUID()
  const batch = qualityBatch('Check refund retries', 'Report ' + sessionToken, '')
  assert.equal(JSON.stringify(batch).includes(sessionToken), false)
  const report = '断言退款记录条数等于 1，2 项通过。'
  const unsure = assessQuality(null, { report })
  assert.equal(unsure.finding, 'unknown')
  assert.deepEqual(unsure.checks[1], { kind: 'evidence', passed: true, source: 'report' })
  const pass = { type: 'choice', choice: 'pass', probabilities: { pass: 0.9, fail: 0.08, unknown: 0.02 } }
  const result = decodeBatch(local, batch, {
    model: 'multilingual', answers: { coverage: pass, evidence: pass, consistency: pass },
  })
  assert.equal(assessQuality(result, { report }).finding, 'supported')
  assert.equal(assessQuality(result, { report: '2 passed, 1 failed' }).finding, 'conflict')
  assert.equal(assessQuality(result, { report: '2 passed, 0 failed' }).finding, 'supported')
  assert.equal(assessQuality(result, { report: report + 'x'.repeat(1200) }).finding, 'unknown')
  assert.equal(assessQuality(result, { report: '完成了' }).finding, 'indirect')
  assert.equal(assessQuality(result, { report: '', fact: 'missing' }).finding, 'missing')
  assert.equal(assessQuality(result, { report, fact: 'conflict' }).finding, 'conflict')
})

test('managed Laya assists by default, operator choices and per-space overrides survive restart', async (t) => {
  const root = makeTempDir('relay-so-settings-')
  const first = await createTestApp(root, { authToken: 'controller-token' })
  t.after(first.close)
  const headers = { authorization: 'Bearer controller-token', 'idempotency-key': 'so-save' }
  const denied = await first.app.inject({
    method: 'GET',
    url: previewPath,
    headers: { authorization: 'Bearer ' + deriveAgentToken('controller-token') },
  })
  assert.equal(denied.statusCode, 403)
  const preview = (await first.app.inject({ method: 'GET', url: previewPath, headers })).json().data
  assert.equal(preview.enabled, true)
  assert.equal(preview.mode, 'assist')
  assert.equal(preview.profile.preset, 'laya')
  assert.equal(preview.profile.model, 'multilingual')
  assert.equal(preview.profile.managed, true)
  assert.equal(preview.runtime.status, 'idle')
  const { db } = first.services
  db.prepare(
    `INSERT INTO studio_spaces (id,name,exchange_parent_dir,exchange_dir,created_at,updated_at)
    VALUES ('private','Private','','','now','now')`,
  ).run()
  const payload = {
    enabled: true,
    expectedVersion: 0,
    profiles: [
      local,
      {
        ...local,
        id: 'jev',
        preset: 'jev',
        managed: false,
        baseUrl: 'https://api.typesafe.ai/v1/',
        credentialSlot: 'DEMO',
        model: 'jev-latest',
      },
    ],
    defaultBinding: { mode: 'observe', profileId: 'jev' },
    overrides: [{ mode: 'off', scopeKey: 'studio:private' }],
  }
  const write = (key: string, body: object) =>
    first.app.inject({
      method: 'PUT',
      url: settingsPath,
      headers: { ...headers, 'idempotency-key': key },
      payload: body,
    })
  const firstWrite = await write('save', payload)
  assert.equal(firstWrite.statusCode, 200, firstWrite.body)
  assert.equal(firstWrite.json().data.version, 1)
  assert.equal((await write('save', payload)).body, firstWrite.body)
  assert.equal((await write('save', { ...payload, enabled: false })).statusCode, 409)
  assert.equal((await write('another', payload)).statusCode, 409)
  // Simulate the schema that already had saved bindings, before Collab reviews.
  const { run } = await first.services.studioCollab.createRun({ spaceId: 'private', title: 'Existing team' })
  const { task } = first.services.studioCollab.createTask(run.id, { title: 'Existing work' })
  first.services.db.exec(`
    DROP TABLE studio_system_one_collab;
    ALTER TABLE studio_collab_tasks DROP COLUMN result_since;
    PRAGMA user_version = 32;
  `)
  await first.close()
  const second = await createTestApp(root)
  t.after(second.close)
  assert.equal(second.services.studioCollab.getTask(task.id).task.title, 'Existing work')
  assert.deepEqual(second.services.systemOne.collab.preview(run.id).reviews, [])
  assert.equal(second.services.db.prepare('SELECT result_since FROM studio_collab_tasks WHERE id = ?').get(task.id)?.result_since, null)
  assert.equal(second.services.db.prepare('SELECT COUNT(*) AS total FROM studio_system_one_collab').get()?.total, 0)
  const data = (await second.app.inject({ method: 'GET', url: settingsPath + '?scopeKey=studio%3Aprivate' })).json()
    .data
  assert.equal(data.effective.mode, 'off')
  assert.equal(data.defaultBinding.mode, 'observe')
  assert.equal(data.diagnostics.jev.credentialState, 'missing')
  second.services.db.prepare('DELETE FROM studio_spaces WHERE id=?').run('private')
  const disabled = await second.app.inject({
    method: 'PUT',
    url: settingsPath,
    headers: { 'idempotency-key': 'stop' },
    payload: { ...payload, expectedVersion: 1, enabled: false },
  })
  assert.equal(disabled.statusCode, 200)
  assert.equal((await second.app.inject({ method: 'GET', url: previewPath })).json().data.enabled, false)
})

test('draft probes target the chosen service once, enforce credential binding and never follow redirects', async (t) => {
  const hits: string[] = []
  const received = Promise.withResolvers<void>()
  const release = Promise.withResolvers<void>()
  const upstream = createServer(async (req, res) => {
    hits.push(req.url!)
    let body = ''
    for await (const chunk of req) body += chunk
    if (req.url === '/v1/systemone') {
      assert.equal(req.headers.authorization, 'Bearer bound-secret')
      assert.equal(JSON.parse(body).model, 'multilingual')
      assert.deepEqual(Object.keys(JSON.parse(body).questions), ['choice', 'score', 'binary'])
      received.resolve()
      await release.promise
      res.end(JSON.stringify(fixture))
    } else {
      res.writeHead(307, { Location: '/v1/systemone' }).end()
    }
  })
  await new Promise<void>((resolve) => upstream.listen(0, '127.0.0.1', resolve))
  t.after(() => {
    release.resolve()
    upstream.close()
    upstream.closeAllConnections()
  })
  const address = upstream.address()
  assert.ok(address && typeof address !== 'string')
  const baseUrl = `http://127.0.0.1:${address.port}/v1`
  const instance = await createTestApp(makeTempDir('relay-so-probe-'), {
    env: {
      MATRIX_STUDIO_SYSTEM_ONE_API_KEY_TEST: 'bound-secret',
      MATRIX_STUDIO_SYSTEM_ONE_URL_TEST: baseUrl,
    },
  })
  t.after(instance.close)
  const profile = { ...local, managed: false, baseUrl, credentialSlot: 'TEST' }
  const probe = (p: Profile, key: string = randomUUID()) =>
    instance.app.inject({
      method: 'POST',
      url: settingsPath + '/test',
      headers: { 'idempotency-key': key },
      payload: { expectedVersion: 0, profile: p },
    })
  const pending = probe(profile, 'once').then((r) => r)
  await received.promise
  assert.equal((await probe(profile, 'once')).statusCode, 409)
  release.resolve()
  const result = await pending
  assert.equal(result.json().data.status, 'ready', result.body)
  assert.equal(result.body.includes('bound-secret'), false)
  assert.equal((await probe(profile, 'once')).body, result.body)
  assert.equal((await probe({ ...profile, baseUrl: baseUrl + '/proxy' })).json().data.reason, 'url_mismatch')
  assert.equal(
    (await probe({ ...profile, baseUrl: baseUrl + '/proxy', credentialSlot: null })).json().data.status,
    'failed',
  )
  for (const url of [
    'http://example.org/v1',
    'http://127.0.0.1:4080/v1',
    baseUrl + '/../x',
    baseUrl + '?key=1',
    baseUrl + '/systemone',
  ]) {
    assert.equal((await probe({ ...profile, baseUrl: url })).statusCode, 400)
  }
  assert.deepEqual(hits, ['/v1/systemone', '/v1/proxy/systemone'])
  assert.equal(instance.services.systemOne.preview().profile?.managed, true)
})

test('Jev aliases, Laya checkpoints and unreliable options are checked independently of business routing', () => {
  const jev: Profile = { ...local, preset: 'jev', model: 'jev-preview', managed: false }
  assert.equal(decodeBatch(jev, probeBatch, { ...fixture, model: 'jev-1.16.0' }).identity, 'routed')
  assert.equal(decodeBatch(jev, probeBatch, fixture).identity, 'mismatch')
  assert.equal(decodeBatch(local, probeBatch, { ...fixture, routing: undefined }).identity, 'unverified')
  assert.equal(decodeBatch({ ...local, model: null }, probeBatch, fixture).identity, 'routed')
  const result = decodeBatch(local, probeBatch, {
    ...fixture,
    usage: { truncated_questions: ['score'], options: { choice: { total: 3, distinct: 2 } } },
  })
  assert.deepEqual(result.issues, { choice: 'ambiguous', score: 'truncated' })
  assert.deepEqual(result.answers.binary, { kind: 'binary', probabilityYes: 0.9 })
  assert.throws(() => decodeBatch(local, probeBatch, { ...fixture, answers: { ...fixture.answers, extra: {} } }))
  const input = {
    goal: '查看 C:\\work\\a.ts token=private',
    requestedAction: 'investigate',
    projects: Array.from({ length: 20 }, (_, i) => ({ code: 'A' + i, name: 'app', id: 'secret-id-' + i })),
  } as RouteInput
  const batches = routeBatches(input, '')
  assert.equal(batches.length, 3)
  assert.doesNotMatch(JSON.stringify(batches), /private|work|secret-id/)
  assert.equal(
    routeAdvice(input, {
      need_0: { kind: 'binary', probabilityYes: 0.98 },
      role_0: {
        kind: 'choice',
        value: 'implement_candidate',
        probabilities: { implement_candidate: 1, unknown: 0 },
      },
    }),
    null,
  )
})
