import assert from 'node:assert/strict'
import test from 'node:test'
import { deriveAgentToken } from '../src/auth.js'
import { nvidiaMemory, windowsMemory } from '../src/studio/host-resources.js'
import { createTestApp, makeTempDir } from './helper.js'

test('dedicated memory sums device readings, preserving unavailable totals and missing data', () => {
  const MiB = 1024 * 1024
  assert.deepEqual(nvidiaMemory('512, 2048\r\n1024, 4096\r\n'), { usedBytes: 1536 * MiB, totalBytes: 6144 * MiB })
  assert.deepEqual(nvidiaMemory('0, 8192'), { usedBytes: 0, totalBytes: 8192 * MiB })
  assert.equal(nvidiaMemory('15, 0'), null)
  assert.equal(nvidiaMemory('512, 2048\n[N/A], 4096'), null)
  assert.deepEqual(windowsMemory('"(PDH-CSV 4.0)","device"\r\n"12/30/2026 00:00:01","1024.0","512,0"\r\n'), {
    usedBytes: 1536, totalBytes: null,
  })
  assert.equal(windowsMemory('"12/30/2026 00:00:01"," "'), null)
  assert.equal(windowsMemory('Counter not found'), null)
})

test('operator-only resources endpoint shares concurrent samples and leaves Laya idle', async (t) => {
  const instance = await createTestApp(makeTempDir('relay-host-monitor-'), { authToken: 'controller-token' })
  t.after(instance.close)
  const read = (token: string) => instance.app.inject({
    method: 'GET', url: '/api/v1/studio/resources', headers: { authorization: 'Bearer ' + token },
  })
  const denied = await read(deriveAgentToken('controller-token'))
  assert.equal(denied.statusCode, 403)
  const [first, second] = await Promise.all([read('controller-token'), read('controller-token')])
  assert.equal(first.statusCode, 200)
  assert.equal(first.headers['cache-control'], 'no-store')
  const snapshot = first.json().data
  assert.deepEqual(snapshot, second.json().data)
  assert.ok(snapshot.cpuPercent === null || (snapshot.cpuPercent >= 0 && snapshot.cpuPercent <= 100))
  assert.ok(snapshot.memory.totalBytes > 0 && snapshot.memory.usedBytes <= snapshot.memory.totalBytes)
  assert.deepEqual(snapshot.laya, { status: 'idle', reason: null, rssBytes: null })
})
