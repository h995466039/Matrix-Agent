// Deterministic harness E2E: a Bot profile owned automation runs through the
// real scheduler/generation worker with an explicit automation session
// permission (full_access), calls a real studio_run_command tool through the
// local tool bridge and returns its real stdout. Uses the fake OpenCode CLI.
//
// Run after `npm run build`:
//   node tests/e2e/studio-harness-bot-automation.mjs
import assert from 'node:assert/strict'
import { spawn, spawnSync } from 'node:child_process'
import fs from 'node:fs'
import { createServer } from 'node:net'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { makeRepo, makeRoot, repoRoot } from '../ui/lib/harness.mjs'

const THIS_DIR = path.dirname(fileURLToPath(import.meta.url))
const FAKE_SCRIPT = path.join(THIS_DIR, '..', 'harness', 'studio-tool-fake-opencode.mjs')
const isWindows = process.platform === 'win32'
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

function freePort() {
  return new Promise((resolve, reject) => {
    const server = createServer()
    server.once('error', reject)
    server.listen(0, '127.0.0.1', () => {
      const { port } = server.address()
      server.close(() => resolve(port))
    })
  })
}

function createFakeOpencodeWrapper(binDir) {
  fs.mkdirSync(binDir, { recursive: true })
  const wrapper = path.join(binDir, isWindows ? 'opencode.cmd' : 'opencode')
  const contents = isWindows
    ? `@echo off\r\n"${process.execPath}" "${FAKE_SCRIPT}" %*\r\n`
    : `#!/bin/sh\nexec "${process.execPath}" "${FAKE_SCRIPT}" "$@"\n`
  fs.writeFileSync(wrapper, contents, { mode: 0o755 })
  return wrapper
}

async function startTempBackend(root, binDir) {
  const dataDir = path.join(root, 'data')
  const worktrees = path.join(dataDir, 'worktrees')
  fs.mkdirSync(worktrees, { recursive: true })
  const port = await freePort()
  const logs = path.join(root, 'backend.log')
  fs.writeFileSync(logs, '')
  const env = {
    ...Object.fromEntries(
      Object.entries(process.env).filter(
        ([key]) => !/^(RELAY_|MATRIX_|E2E_)/.test(key) && !/^path$/i.test(key),
      ),
    ),
    PATH: `${binDir}${path.delimiter}${process.env.PATH ?? ''}`,
    RELAY_HOST: '127.0.0.1',
    RELAY_PORT: String(port),
    RELAY_DATA_DIR: dataDir,
    RELAY_WORKTREES_ROOT: worktrees,
    RELAY_ALLOWED_WORKTREE_ROOTS: worktrees,
    RELAY_WEB_DIR: path.join(repoRoot, 'frontend', 'dist'),
    RELAY_PROBE_ON_START: 'false',
    RELAY_PROBE_INTERVAL_SEC: '0',
    RELAY_COORDINATOR: 'off',
    // Deterministic fake OpenCode CLI path: keep the built-in Magpie HTTP
    // model out of this catalog so the legacy CLI target exercises the CLI.
    RELAY_STUDIO_DEMO_CATALOG: '1',
  }
  const child = spawn(process.execPath, [path.join(repoRoot, 'backend', 'dist', 'server.js')], {
    cwd: repoRoot,
    env,
    stdio: ['ignore', 'pipe', 'pipe'],
  })
  child.stdout.on('data', (chunk) => fs.appendFileSync(logs, chunk))
  child.stderr.on('data', (chunk) => fs.appendFileSync(logs, chunk))
  const baseUrl = `http://127.0.0.1:${port}`
  let seq = 0
  const api = async (method, apiPath, body) => {
    const response = await fetch(`${baseUrl}/api/v1${apiPath}`, {
      method,
      headers: {
        accept: 'application/json',
        ...(body !== undefined ? { 'content-type': 'application/json' } : {}),
        ...(method !== 'GET' ? { 'idempotency-key': `harness-bot-${++seq}` } : {}),
      },
      ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
    })
    const text = await response.text()
    let parsed
    try {
      parsed = JSON.parse(text)
    } catch {
      parsed = text
    }
    return { status: response.status, body: parsed, data: parsed?.ok ? parsed.data : undefined }
  }
  try {
    for (let attempt = 0; attempt < 120; attempt += 1) {
      if (child.exitCode !== null) throw new Error(`backend exited early: ${fs.readFileSync(logs, 'utf8')}`)
      try {
        if ((await api('GET', '/health')).status === 200) break
      } catch {
        // still booting
      }
      await sleep(150)
    }
    return { child, baseUrl, api, logs }
  } catch (error) {
    spawnSync('taskkill', ['/pid', String(child.pid), '/T', '/F'], { stdio: 'ignore' })
    throw error
  }
}

function ok(reply, what) {
  assert.ok(reply.status < 400 && reply.body?.ok, `${what}: ${reply.status} ${JSON.stringify(reply.body)?.slice(0, 800)}`)
  return reply.data
}

async function waitRun(api, automationId, runId, timeout = 90000) {
  const deadline = Date.now() + timeout
  let last = null
  while (Date.now() < deadline) {
    const run = ok(
      await api('GET', `/studio/automations/${automationId}/runs/${runId}`),
      'automation run detail',
    )
    last = run
    if (run.state === 'completed') return run
    if (['failed', 'stopped', 'canceled', 'rejected', 'skipped_precheck'].includes(run.state)) {
      throw new Error(`automation run ended as ${run.state}: ${JSON.stringify(run)}`)
    }
    await sleep(250)
  }
  throw new Error(`automation run did not finish: ${JSON.stringify(last)}`)
}

async function waitProjection(api, cid, predicate, timeout = 90000) {
  const deadline = Date.now() + timeout
  let last = null
  while (Date.now() < deadline) {
    const projection = ok(await api('GET', `/conversations/${cid}`), 'projection')
    last = projection
    if (predicate(projection)) return projection
    await sleep(250)
  }
  throw new Error(`projection did not satisfy predicate: ${JSON.stringify(last)?.slice(0, 1200)}`)
}

const root = makeRoot()
const repo = makeRepo(root, 'harness-bot-repo')
const binDir = path.join(root, 'bin')
createFakeOpencodeWrapper(binDir)
const backend = await startTempBackend(root, binDir)
try {
  const project = ok(
    await backend.api('POST', '/projects', {
      code: 'BOTHARNESS',
      name: 'Harness Bot Repo',
      path: repo,
      allowedHarnesses: ['PI', 'DSH'],
    }),
    'register project',
  ).project
  const profile = ok(
    await backend.api('POST', '/studio/profiles', {
      kind: 'bot',
      name: 'Harness Ops Bot',
      bio: 'Deterministic bot for scheduled harness verification.',
      instructions: '执行给定指令并汇报真实工具结果。',
      modelId: 'mdl-opencode-go-deepseek-v41-flash',
      tools: ['files', 'checks', 'write'],
      projectIds: [project.id],
      enabled: true,
    }),
    'create bot profile',
  ).item
  assert.equal(profile.kind, 'bot')

  const marker = `BOT_AUTO_${Date.now().toString(36).toUpperCase()}`
  const command = `node -e "console.log('${marker}')"`
  const plan = [{ name: 'run_command', arguments: { projectId: project.id, command } }]
  const automation = ok(
    await backend.api('POST', '/studio/automations', {
      name: 'Harness Bot scheduled run',
      owner: { kind: 'bot', id: profile.id, version: profile.version },
      projectIds: [project.id],
      instruction: `运行命令并汇报真实结果。\nE2E_PLAN:${JSON.stringify(plan)}`,
      schedule: 'manual',
      at: '09:30',
      timeZone: 'Asia/Shanghai',
      enabled: true,
      reuse: false,
      sessionPermission: 'full_access',
    }),
    'create automation',
  ).item
  assert.equal(automation.owner.kind, 'bot')
  assert.equal(automation.owner.id, profile.id)
  assert.equal(automation.sessionPermission, 'full_access')

  const run = ok(
    await backend.api('POST', `/studio/automations/${automation.id}/runs`, {
      expectedVersion: automation.version,
      dryRun: false,
    }),
    'run automation',
  )
  assert.equal(run.state, 'queued')
  assert.match(String(run.conversationId ?? ''), /^CNV-/)
  const done = await waitRun(backend.api, automation.id, run.runId)
  assert.equal(done.state, 'completed')
  assert.equal(done.conversationId, run.conversationId)
  assert.equal(done.schedulerKind, 'reply')

  const projection = await waitProjection(
    backend.api,
    run.conversationId,
    (value) => {
      const reply = value.items.filter((item) => item.sourceType === 'studio_reply').at(-1)?.body ?? ''
      return reply.includes(marker) && !value.studio.activeGeneration
    },
  )
  assert.equal(projection.studio.sessionPermission.mode, 'full_access')
  const reply = projection.items.filter((item) => item.sourceType === 'studio_reply').at(-1)?.body ?? ''
  assert.match(reply, /E2E_DONE/)
  assert.match(reply, new RegExp(marker))
  const tool = projection.items.filter((item) => item.sourceType === 'studio_tool').at(-1)
  assert.equal(tool?.payload?.name, 'run_command')
  assert.equal(tool?.payload?.state, 'completed')
  assert.equal(tool?.payload?.decision, 'auto')
  assert.match(String(tool?.payload?.resultPreview ?? ''), new RegExp(marker))
  const userItem = projection.items.find(
    (item) => item.sourceType === 'studio_user' || item.sourceType === 'user_input',
  )
  assert.match(String(userItem?.body ?? ''), /E2E_PLAN:/)

  console.log(
    'STUDIO HARNESS BOT AUTOMATION E2E PASS',
    JSON.stringify({
      profileId: profile.id,
      automationId: automation.id,
      runId: done.runId,
      conversationId: done.conversationId,
      marker,
      replyTail: reply.slice(-300),
      root,
    }),
  )
} catch (error) {
  console.error('[harness-bot-automation-e2e] FAIL', error)
  try {
    console.error('[harness-bot-automation-e2e] backend log tail:', fs.readFileSync(backend.logs, 'utf8').slice(-3000))
  } catch {}
  process.exitCode = 1
} finally {
  if (backend.child?.pid) {
    if (isWindows) spawnSync('taskkill', ['/pid', String(backend.child.pid), '/T', '/F'], { stdio: 'ignore' })
    else {
      try {
        process.kill(backend.child.pid, 'SIGTERM')
      } catch {}
    }
  }
}
