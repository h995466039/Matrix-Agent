// Scenario driver.
//
//   node tests/scenarios/driver.mjs --rust <callback-url> <scenario-dir>
//   node tests/scenarios/driver.mjs --http <base-url> <scenario-dir>
//
// Loads every case from `cases.mjs`, runs it step by step and reports each
// result as a JSON line (`PASS …` / `FAIL …`). With `--rust` every platform
// call is forwarded to the tokio test server; with `--http` the same calls
// become plain `fetch` against a running `relay` binary.
import { createRequire } from 'node:module'
import { existsSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

const require = createRequire(import.meta.url)
const here = dirname(fileURLToPath(import.meta.url))
const args = process.argv.slice(2)
const mode = args[0]
const target = args[1]
const scenarioDir = args[2] ?? here

if (!['--rust', '--http'].includes(mode) || !target) {
  console.error('usage: driver.mjs --rust <url> | --http <base-url> [scenario-dir]')
  process.exit(2)
}

const { cases } = await import(new URL('./cases.mjs', `file:///${join(scenarioDir, 'cases.mjs').replace(/\\/g, '/')}`))

// ------------------------------------------------------------------ transport

async function rpc(message) {
  const response = await fetch(target, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(message),
  })
  return response.json()
}

const httpBase = (() => {
  if (mode !== '--http') return null
  const raw = new URL(target)
  return { origin: raw.origin, prefix: (raw.pathname.replace(/\/+$/, '') || '/api/v1') }
})()

async function api(method, path, body, extra = {}) {
  if (mode === '--http') {
    const headers = { accept: 'application/json', ...(extra.headers ?? {}) }
    const init = { method, headers }
    if (body !== undefined && body !== null) {
      headers['content-type'] = 'application/json'
      init.body = JSON.stringify(body)
    }
    if (extra.token) headers.authorization = `Bearer ${extra.token}`
    // API routes live under the configured prefix; console/static routes are
    // served from the origin. Keep the same case file usable for both.
    const firstSegment = path.split('?')[0].split('/').filter(Boolean)[0] ?? ''
    const apiRoots = new Set([
      'health',
      'bootstrap',
      'config',
      'projects',
      'missions',
      'messages',
      'inbox',
      'runs',
      'artifacts',
      'approvals',
      'events',
      'harnesses',
      'engines',
    ])
    const targetUrl =
      path.startsWith('/api/') || apiRoots.has(firstSegment)
        ? `${httpBase.origin}${httpBase.prefix}${path}`
        : `${httpBase.origin}${path}`
    const response = await fetch(targetUrl, init)
    const text = await response.text()
    if (extra.raw) {
      const headersOut = {}
      response.headers.forEach((value, key) => {
        headersOut[key] = value
      })
      return { status: response.status, headers: headersOut, body: text, ok: false }
    }
    let parsed = null
    try {
      parsed = JSON.parse(text)
    } catch {
      parsed = null
    }
    const ok = parsed ? parsed.ok === true : false
    return {
      status: response.status,
      headers: Object.fromEntries(response.headers),
      body: parsed ?? text,
      text,
      ok,
      data: parsed?.data ?? null,
      error: parsed?.error ?? null,
    }
  }
  return rpc({
    method: 'api',
    httpMethod: method,
    path,
    body: body ?? null,
    headers: extra.headers ?? {},
  })
}

// --------------------------------------------------------------------- stream

function makeStream(path) {
  if (mode === '--http') {
    const token = process.env.RELAY_AUTH_TOKEN
    const suffix = token ? `?token=${encodeURIComponent(token)}` : ''
    return `${httpBase.origin}${httpBase.prefix}${path}${suffix}`
  }
  return rpc({ method: 'stream', path }).then((reply) => reply.url)
}

async function collectStream(thenableUrl, wanted, timeoutMs) {
  const url = await thenableUrl
  if (!url) throw new Error('stream url unavailable')
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), timeoutMs)
  const seen = []
  try {
    const response = await fetch(url, { signal: controller.signal })
    const reader = response.body.getReader()
    const decoder = new TextDecoder()
    let buffer = ''
    while (true) {
      const { value, done } = await reader.read()
      if (done) break
      buffer += decoder.decode(value, { stream: true })
      let split
      while ((split = buffer.indexOf('\n\n')) >= 0) {
        const frame = buffer.slice(0, split)
        buffer = buffer.slice(split + 2)
        const event = /^event:\s*(.+)$/m.exec(frame)?.[1]?.trim()
        const id = /^id:\s*(.+)$/m.exec(frame)?.[1]?.trim()
        if (event) {
          seen.push({ event, id, data: frame })
          if (wanted.every((name) => seen.some((item) => item.event === name))) {
            return seen.map((item) => item.event)
          }
        }
      }
    }
  } catch (error) {
    if (error.name !== 'AbortError') throw error
  } finally {
    clearTimeout(timer)
    controller.abort()
  }
  const types = seen.map((item) => item.event)
  if (wanted.every((name) => types.includes(name))) return types
  throw new Error(`stream never delivered ${wanted.join(',')}; saw ${types.join(',') || '(nothing)'}`)
}

// ---------------------------------------------------------------------- seeds

// `ctx.seed.standard(state)` is shorthand for "two repos + a mission + its
// threads" used by most cases.
const seeds = {
  async projects(state) {
    state.alpha = state.alpha ?? (await ctx.harness.repo('alpha'))
    state.beta = state.beta ?? (await ctx.harness.repo('beta'))
    if (!state.alphaId) {
      state.alphaId = (
        await (async () => {
          const reply = await api('POST', '/projects', {
            code: 'ALPHA',
            name: 'Alpha service',
            path: state.alpha,
            allowedHarnesses: ['PI', 'DSH'],
          })
          if (!reply.ok) throw new Error(`seed project alpha: ${JSON.stringify(reply.error)}`)
          return reply.data
        })()
      ).project.id
    }
    if (!state.betaId) {
      state.betaId = (
        await (async () => {
          const reply = await api('POST', '/projects', {
            code: 'BETA',
            name: 'Beta web',
            path: state.beta,
            allowedHarnesses: ['OPENCODE', 'PI'],
          })
          if (!reply.ok) throw new Error(`seed project beta: ${JSON.stringify(reply.error)}`)
          return reply.data
        })()
      ).project.id
    }
  },
  async standard(state) {
    await seeds.projects(state)
    if (!state.missionId) {
      const reply = await api('POST', '/missions', {
        name: 'Standard mission',
        owner: 'Ada',
        brief: 'Seeded for a run scenario',
        projectIds: [state.alphaId, state.betaId],
      })
      if (!reply.ok) throw new Error(`seed mission: ${JSON.stringify(reply.error)}`)
      const mission = reply.data.mission
      state.missionId = mission.id
      state.alphaThread = mission.threads.find((thread) => thread.projectCode === 'ALPHA').id
      state.betaThread = mission.threads.find((thread) => thread.projectCode === 'BETA').id
    }
  },
}

// ------------------------------------------------------------------------ run

const ctx = {
  api,
  harness: {
    async repo(name) {
      if (mode === '--rust') {
        const reply = await rpc({ method: 'repo', name })
        return reply.path
      }
      const { makeRepo } = await httpHarness()
      return makeRepo(name)
    },
    get root() {
      return process.env.RELAY_TEST_ROOT ?? '(external harness)'
    },
  },
  async thread(missionId, threadId) {
    const reply = await api('GET', `/missions/${missionId}/collaboration`)
    if (!reply.ok) throw new Error(`snapshot: ${JSON.stringify(reply.error)}`)
    return reply.data.threads.find((thread) => thread.id === threadId)
  },
  stream: makeStream,
  collectStream,
  sleep: (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
  outsideWorktreeRoot() {
    return mode === '--rust'
      ? '/definitely/outside/the/worktree/allowlist'
      : require('node:path').join(require('node:os').tmpdir(), 'relay-outside-worktrees')
  },
  seed: seeds,
}

async function httpHarness() {
  // In --http mode the driver owns the Git repositories; the binary only
  // records their paths.
  const fs = require('node:fs')
  const path = require('node:path')
  const { execFileSync } = require('node:child_process')
  const root = process.env.RELAY_TEST_ROOT ?? fs.mkdtempSync(path.join(require('node:os').tmpdir(), 'relay-ui-'))
  return {
    makeRepo(name) {
      const repo = path.join(root, 'repos', name)
      fs.mkdirSync(repo, { recursive: true })
      if (!existsSync(path.join(repo, '.git'))) {
        execFileSync('git', ['init', '-q', '-b', 'main'], { cwd: repo })
        fs.writeFileSync(path.join(repo, 'README.md'), `# ${name}\n`)
        execFileSync('git', ['add', '.'], { cwd: repo })
        execFileSync('git', ['-c', 'user.name=Relay Test', '-c', 'user.email=relay-test@local', 'commit', '-q', '-m', 'initial'], { cwd: repo })
      }
      return repo
    },
  }
}

// --------------------------------------------------------------------- runner

const only = process.env.RELAY_CASES ? new RegExp(process.env.RELAY_CASES) : null
const outDir = process.env.RELAY_REPORT_DIR
const fs = require('node:fs')
const path = require('node:path')

let passed = 0
const failures = []
for (const testCase of cases) {
  if (only && !only.test(testCase.id) && !only.test(testCase.capability)) continue
  if (mode === '--rust') {
    const reset = await rpc({ method: 'reset' })
    if (!reset.ok) throw new Error(`reset before ${testCase.id}: ${JSON.stringify(reset)}`)
  }
  const state = {}
  for (const step of testCase.steps) {
    const label = `${testCase.id}/${step.id}`
    const started = Date.now()
    try {
      await step.fn(ctx, state)
      passed += 1
      console.log(`PASS ${label} (${Date.now() - started}ms)`)
    } catch (error) {
      const message = String(error?.stack ?? error).split('\n').slice(0, 6).join('\n    ')
      failures.push({ caseId: testCase.id, capability: testCase.capability, step: step.id, error: message })
      console.log(`FAIL ${label}\n    ${message}`)
      break
    }
  }
}

const report = {
  file: `driver-${mode.replace(/^-+/, '')}`,
  passed: Array.from({ length: passed }, (_, index) => ({ index })),
  failures,
}
if (outDir) {
  fs.mkdirSync(outDir, { recursive: true })
  fs.writeFileSync(path.join(outDir, `${Date.now()}-driver.json`), JSON.stringify(report, null, 2))
}
console.log(`SUMMARY ${passed} passed, ${failures.length} failed`)
if (mode === '--rust') {
  await rpc({ method: 'quit' }).catch(() => {})
}
process.exit(failures.length === 0 ? 0 : 1)
