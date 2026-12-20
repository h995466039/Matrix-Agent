#!/usr/bin/env node
// Long-conversation pagination benchmark with a synthetic 10,000-entry mission.
// Requires `npm run build` so backend/dist exists.
import { execFileSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { performance } from 'node:perf_hooks'
import { createRelayApp } from '../backend/dist/app.js'
import { readConversation } from '../backend/dist/conversation/reader.js'

const entries = 10_000
const samples = 30
const root = mkdtempSync(path.join(realpathSync.native(os.tmpdir()), 'relay-bench-conversation-'))
const instance = await createRelayApp({
  env: {}, dataDir: root, host: '127.0.0.1', port: 0, probeOnStart: false, probeIntervalSec: 0,
  probeTimeoutMs: 1000, coordinatorEnabled: false, logger: false,
})
try {
  const { services } = instance
  const { db } = services
  const repo = path.join(root, 'web')
  mkdirSync(repo, { recursive: true })
  execFileSync('git', ['init', '-b', 'main'], { cwd: repo, stdio: 'pipe' })
  execFileSync('git', ['config', 'user.email', 'relay-bench@example.com'], { cwd: repo, stdio: 'pipe' })
  execFileSync('git', ['config', 'user.name', 'Relay Bench'], { cwd: repo, stdio: 'pipe' })
  writeFileSync(path.join(repo, 'README.md'), '# Bench\n')
  execFileSync('git', ['add', 'README.md'], { cwd: repo, stdio: 'pipe' })
  execFileSync('git', ['commit', '-m', 'chore: initial commit'], { cwd: repo, stdio: 'pipe' })
  const project = await services.projects.register({
    code: 'WEB', name: 'Web', path: repo, allowedHarnesses: ['PI'], autoCrossReview: false,
  })
  const mission = services.missions.create({
    name: '长历史基准', owner: 'Operator', brief: '测量 10000 条会话分页', projectIds: [project.id], intent: 'build',
  })
  db.exec(`WITH RECURSIVE history(num) AS (SELECT 1 UNION ALL SELECT num + 1 FROM history WHERE num < 10000)
    INSERT INTO conversation_entries(mission_id, kind, created_at, actor, author, body, metadata, source_key)
    SELECT '${mission.id}', 'message', '2026-12-19T00:00:00.000Z', 'system', 'Relay', '进展-' || num, '{}', NULL FROM history`)
  const highWater = Number((db.prepare('SELECT high_water FROM conversations WHERE mission_id = ?').get(mission.id)).high_water)
  const p95 = values => values.toSorted((left, right) => left - right)[Math.ceil(values.length * 0.95) - 1]

  for (let index = 0; index < 5; index += 1) readConversation(db, mission.id, { limit: 60 })
  const latest = []
  const deep = []
  const backwards = []
  for (let index = 0; index < samples; index += 1) {
    let started = performance.now()
    readConversation(db, mission.id, { limit: 60 })
    latest.push(performance.now() - started)
    started = performance.now()
    readConversation(db, mission.id, { before: Math.floor(highWater / 2), limit: 60 })
    deep.push(performance.now() - started)
    started = performance.now()
    let before
    for (;;) {
      const page = readConversation(db, mission.id, before === undefined ? { limit: 60 } : { before, limit: 60 })
      if (!page.hasMore) break
      before = page.entries[0].seq
    }
    backwards.push(performance.now() - started)
  }
  const summary = {
    dataset: { entries: highWater, pages: Math.ceil(highWater / 60) },
    samples,
    node: process.version,
    platform: `${process.platform} ${os.arch()} ${os.release()}`,
    p95Ms: { latestPage: +p95(latest).toFixed(2), deepPage: +p95(deep).toFixed(2), fullBackwardsPaging: +p95(backwards).toFixed(2) },
    maxMs: {
      latestPage: +Math.max(...latest).toFixed(2), deepPage: +Math.max(...deep).toFixed(2),
      fullBackwardsPaging: +Math.max(...backwards).toFixed(2),
    },
  }
  console.log(JSON.stringify(summary, null, 2))
  if (p95(latest) > 150 || p95(deep) > 150 || p95(backwards) > 150) {
    console.error('Long conversation pagination exceeded the 150ms P95 budget.')
    process.exitCode = 1
  }
} finally {
  await instance.close()
  rmSync(root, { recursive: true, force: true })
}
