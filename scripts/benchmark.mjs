#!/usr/bin/env node
// Lightweight control-plane benchmark with a synthetic local dataset.
//
//   node scripts/benchmark.mjs
//   node scripts/benchmark.mjs --missions 500 --spaces 60 --runs 1200
//
// The script creates a throwaway data directory, seeds SQLite directly, and
// measures the routes that feed the shell. It never touches backend/data.
import { mkdtempSync, realpathSync, rmSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { performance } from 'node:perf_hooks'
import { createRelayApp } from '../backend/dist/app.js'

const args = process.argv.slice(2)
const value = (name, fallback) => {
  const index = args.indexOf(name)
  return index >= 0 ? Number(args[index + 1]) : fallback
}
const missionCount = value('--missions', 240)
const spaceCount = value('--spaces', 36)
const runsPerMission = value('--runs', 2)
const iterations = value('--iterations', 30)
const tempRoot = realpathSync.native(os.tmpdir())
const root = mkdtempSync(path.join(tempRoot, 'relay-benchmark-'))
const now = new Date('2026-12-09T09:00:00.000Z').toISOString()

const instance = await createRelayApp({
  env: {},
  dataDir: root,
  host: '127.0.0.1',
  port: 0,
  probeOnStart: false,
  probeIntervalSec: 0,
  probeTimeoutMs: 1000,
  coordinatorEnabled: false,
  logger: false,
})
const { app, services } = instance

function seed() {
  const db = services.db
  const projectIds = []
  const projectCodes = ['WEB', 'API', 'JOB', 'EDGE']
  const insertProject = db.prepare(
    `INSERT INTO projects(
      id, code, name, name_en, path, branch, writer_lock, allowed_harnesses_json,
      worktree_root, auto_cross_review, policy, policy_en, last_commit, last_activity,
      created_at, updated_at, default_agent_id
    ) VALUES (?, ?, ?, ?, ?, ?, NULL, ?, ?, 0, ?, ?, ?, ?, ?, ?, NULL)`,
  )
  projectCodes.forEach((code, index) => {
    const id = `PRJ-BENCH${index}`
    projectIds.push(id)
    insertProject.run(
      id,
      code,
      `${code} service`,
      `${code} service`,
      path.join(root, 'repos', code.toLowerCase()),
      'main',
      '["PI","DSH","OPENCODE"]',
      path.join(root, 'worktrees'),
      'benchmark policy',
      'benchmark policy',
      'abcdef0',
      now,
      now,
      now,
    )
  })

  const insertSpace = db.prepare(
    `INSERT INTO spaces(
      id, code, name, name_en, brief, brief_en, project_ids_json,
      coordinator_json, created_at, updated_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  )
  const insertMission = db.prepare(
    `INSERT INTO missions(
      id, code, name, name_en, status, phase, summary, summary_en, brief, brief_en,
      owner, owner_en, updated_at, space_id, project_ids_json, dependencies_json,
      gates_json, coordinator_json, created_at, analysis_json
    ) VALUES (?, ?, ?, ?, 'planned', ?, ?, ?, ?, ?, 'Bench', 'Bench', ?, ?, ?, '[]',
      '[]', '{}', ?, ?)`,
  )
  const insertThread = db.prepare(
    `INSERT INTO mission_threads(
      id, mission_id, project_id, role, harness, state, initial_task, current_goal,
      goal_completed, last_seen_seq, turn_budget, round_grants, created_at, updated_at, agent_id
    ) VALUES (?, ?, ?, ?, 'PI', 'idle', '', '', 0, 0, 20, 0, ?, ?, 'AGT-ATLAS')`,
  )
  const insertRun = db.prepare(
    `INSERT INTO runs(
      id, mission_id, project_id, task_id, task, task_en, prompt, harness, state,
      phase, phase_en, branch, worktree, elapsed_seconds, started_at, base_commit,
      capabilities_json, current_activity, current_activity_en, last_event, last_event_en,
      evidence_json, result_json, attempt, created_at, updated_at, thread_id, turn_index,
      turn_kind, turn_state, review_required, provider, model, reasoning_effort, agent_id,
      agent_name, agent_accent, agent_icon
    ) VALUES (?, ?, ?, ?, ?, ?, '', 'PI', ?, '执行中', 'Running', 'relay/bench', '',
      12, ?, 'abcdef0', '["cancel"]', 'benchmark', 'benchmark', 'benchmark', 'benchmark',
      '{}', '{}', 1, ?, ?, ?, ?, 'work', 'running', 0, 'fixture', 'fixture-model', '',
      'AGT-ATLAS', 'Atlas', 'amber', 'bot')`,
  )
  const insertRelation = db.prepare(
    `INSERT INTO mission_relations(
      id, mission_id, from_project_code, to_project_code, relation_type,
      topic, detail, source, confidence, state, created_at, updated_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, 'analysis', 0.8, 'proposed', ?, ?)`,
  )
  const insertMessage = db.prepare(
    `INSERT INTO mission_messages(
      id, mission_id, thread_id, author_type, author_name, type, topic, body,
      state, requires_human, round, created_at
    ) VALUES (?, ?, ?, 'agent', 'Atlas', 'note', 'benchmark', ?, 'resolved', 0, 0, ?)`,
  )

  const reports = projectCodes.slice(0, 3).map((code) => ({
    threadId: `THR-BENCH-${code}`,
    projectCode: code,
    projectName: `${code} service`,
    runId: `RUN-BENCH-${code}`,
    involved: true,
    confidence: 'high',
    summary: `${code} participates in the benchmark task with a representative analysis summary.`,
    scope: ['Representative scope item one', 'Representative scope item two'],
    interfaces: [],
    steps: [{ title: `Implement ${code} slice`, dependsOn: [] }],
    relations: [],
    questions: [],
    risks: [],
    state: 'reported',
    createdAt: now,
    updatedAt: now,
  }))
  const analysis = JSON.stringify({
    state: 'complete',
    candidates: projectCodes.slice(0, 3).map((code) => ({ projectCode: code, focus: 'benchmark' })),
    reports,
    plan: {
      summary: 'Benchmark plan',
      participants: projectCodes.slice(0, 3),
      skipped: [],
      interfaces: [],
      warnings: [],
      createdAt: now,
    },
  })

  db.transaction(() => {
    for (let index = 0; index < spaceCount; index += 1) {
      const id = `SPC-BENCH${index}`
      insertSpace.run(
        id,
        id,
        `Benchmark space ${index}`,
        `Benchmark space ${index}`,
        'Synthetic benchmark space',
        'Synthetic benchmark space',
        JSON.stringify(projectIds),
        '{"enabled":true,"mode":"rules"}',
        now,
        now,
      )
    }
    for (let index = 0; index < missionCount; index += 1) {
      const id = `MSN-BENCH${index}`
      const spaceIndex = index % Math.max(1, spaceCount)
      insertMission.run(
        id,
        id,
        `Benchmark mission ${index}`,
        `Benchmark mission ${index}`,
        index % 5 === 0 ? 'implementing' : 'planned',
        `Synthetic mission ${index}`,
        `Synthetic mission ${index}`,
        `Benchmark brief ${index} with a representative cross-repository collaboration goal.`,
        `Benchmark brief ${index} with a representative cross-repository collaboration goal.`,
        now,
        `SPC-BENCH${spaceIndex}`,
        JSON.stringify(projectIds.slice(0, 3)),
        now,
        analysis,
      )
      for (let projectIndex = 0; projectIndex < 3; projectIndex += 1) {
        const code = projectCodes[projectIndex]
        const threadId = `THR-BENCH-${index}-${code}`
        insertThread.run(
          threadId,
          id,
          projectIds[projectIndex],
          `${code} agent`,
          now,
          now,
        )
        for (let runIndex = 0; runIndex < runsPerMission; runIndex += 1) {
          insertRun.run(
            `RUN-BENCH-${index}-${code}-${runIndex}`,
            id,
            projectIds[projectIndex],
            `TSK-BENCH-${index}`,
            `Benchmark task ${index}`,
            `Benchmark task ${index}`,
            runIndex % 3 === 0 ? 'running' : 'queued',
            now,
            now,
            now,
            threadId,
            runIndex + 1,
          )
        }
        insertMessage.run(
          `MSG-BENCH-${index}-${code}`,
          id,
          threadId,
          `Benchmark message ${index} from ${code}`,
          now,
        )
      }
      insertRelation.run(
        `REL-BENCH-${index}-a`,
        id,
        'WEB',
        'API',
        'hierarchy',
        'checkout surface',
        'Benchmark hierarchy',
        now,
        now,
      )
      insertRelation.run(
        `REL-BENCH-${index}-b`,
        id,
        'WEB',
        'API',
        'dependency',
        'POST /checkout',
        'Benchmark dependency',
        now,
        now,
      )
      insertRelation.run(
        `REL-BENCH-${index}-c`,
        id,
        'API',
        'JOB',
        'interface',
        'order.created',
        'Benchmark interface',
        now,
        now,
      )
    }
  })
}

seed()

async function measure(url, headers = undefined, label = url) {
  for (let index = 0; index < 5; index += 1) {
    await app.inject({ method: 'GET', url, ...(headers ? { headers } : {}) })
  }
  const durations = []
  let bytes = 0
  for (let index = 0; index < iterations; index += 1) {
    const started = performance.now()
    const response = await app.inject({
      method: 'GET',
      url,
      ...(headers ? { headers } : {}),
    })
    durations.push(performance.now() - started)
    if (response.statusCode !== 200) {
      throw new Error(`${url} returned ${response.statusCode}: ${response.body.slice(0, 200)}`)
    }
    bytes = Buffer.byteLength(response.rawPayload)
  }
  durations.sort((left, right) => left - right)
  return {
    url: label,
    bytes,
    p50: durations[Math.floor(iterations * 0.5)],
    p95: durations[Math.min(iterations - 1, Math.floor(iterations * 0.95))],
    min: durations[0],
    max: durations[durations.length - 1],
  }
}

try {
  if (args.includes('--sizes')) {
    const probe = await app.inject({ method: 'GET', url: '/api/v1/bootstrap' })
    const payload = JSON.parse(probe.body).data
    const sizes = Object.entries(payload)
      .map(([key, value]) => [key, Buffer.byteLength(JSON.stringify(value))])
      .sort((left, right) => right[1] - left[1])
    console.log('bootstrap field sizes:')
    for (const [key, size] of sizes) {
      console.log(`  ${key.padEnd(16)} ${String(size).padStart(9)} B`)
    }
    const sample = payload.missions[0]
    if (sample) {
      const missionSizes = Object.entries(sample)
        .map(([key, value]) => [key, Buffer.byteLength(JSON.stringify(value))])
        .sort((left, right) => right[1] - left[1])
        .slice(0, 12)
      console.log('sample mission field sizes:')
      for (const [key, size] of missionSizes) {
        console.log(`  ${key.padEnd(16)} ${String(size).padStart(9)} B`)
      }
    }
  }

  const firstMission = await app.inject({
    method: 'GET',
    url: '/api/v1/missions?spaceId=SPC-BENCH0',
  })
  const missionId = JSON.parse(firstMission.body).data.items[0]?.id
  const gzip = { 'accept-encoding': 'gzip' }
  const results = [
    await measure('/api/v1/bootstrap'),
    await measure('/api/v1/bootstrap', gzip, '/api/v1/bootstrap (gzip)'),
    await measure('/api/v1/spaces'),
    await measure('/api/v1/agents'),
    await measure('/api/v1/missions?spaceId=SPC-BENCH0'),
  ]
  if (missionId) {
    results.push(await measure(`/api/v1/missions/${missionId}/collaboration`))
    results.push(
      await measure(
        `/api/v1/missions/${missionId}/collaboration`,
        gzip,
        `/api/v1/missions/${missionId}/collaboration (gzip)`,
      ),
    )
  }
  console.log(
    `dataset: ${spaceCount} spaces · ${missionCount} missions · ${missionCount * 3} threads · ${missionCount * 3 * runsPerMission} runs · ${missionCount * 3} relations`,
  )
  for (const result of results) {
    console.log(
      `${result.url.padEnd(52)} ${String(result.bytes).padStart(9)} B  p50=${result.p50.toFixed(2)}ms  p95=${result.p95.toFixed(2)}ms  min=${result.min.toFixed(2)}ms  max=${result.max.toFixed(2)}ms`,
    )
  }
} finally {
  await instance.close()
  if (path.dirname(root) !== tempRoot || realpathSync.native(root) !== root ||
      !/^relay-benchmark-[a-zA-Z0-9]{6}$/.test(path.basename(root))) {
    throw new Error(`Unexpected benchmark directory: ${root}`)
  }
  rmSync(root, { recursive: true, force: true, maxRetries: 5 })
}
