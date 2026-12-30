import assert from 'node:assert/strict'
import { existsSync } from 'node:fs'
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { test } from 'node:test'
import { LayaRuntime } from '../src/system-one/laya-runtime.js'

test('node --test stays isolated even if the app passes an empty environment', async () => {
  const runtime = new LayaRuntime(undefined, {})
  assert.deepEqual(runtime.status(), { state: 'idle', detail: null })
  await assert.rejects(runtime.ensureReady(), { code: 'install_disabled' })
  assert.deepEqual(runtime.status(), { state: 'failed', detail: 'install_disabled' })
  await runtime.close()
})

test('a canceled caller releases its wait without canceling another caller or preparing any files', async t => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'matrix-laya-test-'))
  const runtime = new LayaRuntime(undefined, {
    MATRIX_STUDIO_LAYA_CACHE: root,
    MATRIX_STUDIO_LAYA_TEST: '1',
    MATRIX_STUDIO_LAYA_AUTOINSTALL: '0',
  })
  t.after(async () => {
    await runtime.close()
    await rm(root, { recursive: true, force: true })
  })
  const version = path.join(root, '0.7.1')
  await assert.rejects(runtime.ensureReady(), { code: 'install_disabled' })
  assert.equal(existsSync(version), false)
  const python = path.join(version, 'venv', process.platform === 'win32' ? 'Scripts/python.exe' : 'bin/python')
  await mkdir(path.dirname(python), { recursive: true })
  await writeFile(python, '')
  await writeFile(path.join(version, 'dependencies.ready'), '0.7.1')
  for (const name of ['encoder/config.json', 'tokenizer/tokenizer_config.json', 'tokenizer/tokenizer.json', 'rl_agent_config.json', 'model.safetensors']) {
    const file = path.join(version, 'multilingual', name)
    await mkdir(path.dirname(file), { recursive: true })
    await writeFile(file, 'corrupted')
  }
  const lock = new DatabaseSync(path.join(version, 'install.sqlite'))
  try {
    lock.exec('BEGIN IMMEDIATE')
    const controller = new AbortController()
    const first = runtime.ensureReady(controller.signal)
    const second = runtime.ensureReady()
    controller.abort()
    await assert.rejects(first, { name: 'AbortError' })
    assert.equal(runtime.status().state, 'starting')
    const interrupted = assert.rejects(second)
    await Promise.all([runtime.close(), runtime.close(), interrupted])
    assert.equal(runtime.status().state, 'idle')
  } finally {
    lock.close()
  }
  await assert.rejects(runtime.ensureReady(), { code: 'install_disabled' })
  assert.equal(existsSync(path.join(version, 'multilingual', 'rl_agent_config.json.part')), false)
})

test('cached multilingual server requires a fresh bearer token and restarts offline', {
  skip: process.env.MATRIX_STUDIO_LAYA_TEST !== '1',
}, async t => {
  const runtime = new LayaRuntime(undefined, { ...process.env, MATRIX_STUDIO_LAYA_AUTOINSTALL: '0' })
  t.after(() => runtime.close())
  const [one, two] = await Promise.all([runtime.ensureReady(), runtime.ensureReady()])
  assert.equal(one.baseUrl, two.baseUrl)
  assert.match(one.baseUrl, /^http:\/\/127\.0\.0\.1:\d+$/)
  assert.equal(runtime.status().state, 'ready')
  const body = JSON.stringify({
    model: 'multilingual', state: '请核对现有测试结果。',
    questions: {
      check: { type: 'choice', instructions: '任务意图', criteria: { verify: '验证结果', other: '其他' } },
    },
  })
  const url = one.baseUrl + '/v1/systemone'
  const options = { method: 'POST', body, headers: { 'Content-Type': 'application/json' } }
  const anonymous = await fetch(url, options)
  assert.equal(anonymous.status, 401)
  await anonymous.body?.cancel()
  const response = await fetch(url, {
    ...options, headers: { ...options.headers, Authorization: 'Bearer ' + one.apiKey },
  })
  assert.equal(response.status, 200)
  const result = await response.json() as { routing: { model: string }; answers: { check: { type: string } } }
  assert.equal(result.routing.model, 'multilingual')
  assert.equal(result.answers.check.type, 'choice')
  await runtime.close()
  await assert.rejects(fetch(one.baseUrl + '/health', { signal: AbortSignal.timeout(1000) }))
  const next = await runtime.ensureReady()
  assert.ok(next.apiKey !== one.apiKey)
})
