// Scenario driver.
//
//   node tests/scenarios/driver.mjs --http <base-url> [scenario-dir]
//
// The acceptance runner supplies an isolated server and test root. Run the
// selected steps over HTTP and write a machine-readable report alongside logs.
import { mkdirSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { makeRepo, makeRoot } from '../ui/lib/harness.mjs'

const here = dirname(fileURLToPath(import.meta.url))
const args = process.argv.slice(2)
const mode = args[0]
const target = args[1]
const scenarioDir = args[2] ?? here

if (mode !== '--http' || !target) {
  console.error('usage: driver.mjs --http <base-url> [scenario-dir]')
  process.exit(2)
}

const { cases } = await import(pathToFileURL(join(scenarioDir, 'cases.mjs')))
const root = process.env.RELAY_TEST_ROOT || makeRoot()

// ------------------------------------------------------------------ transport

const httpBase = (() => {
  const raw = new URL(target)
  return { origin: raw.origin, prefix: raw.pathname.replace(/\/+$/, '') || '/api/v1' }
})()

async function api(method, path, body, extra = {}) {
  const headers = { accept: 'application/json', ...(extra.headers ?? {}) }
  const init = { method, headers }
  if (body !== undefined && body !== null) {
    headers['content-type'] = 'application/json'
    init.body = JSON.stringify(body)
  }
  if (extra.token) headers.authorization = `Bearer ${extra.token}`
  // API routes use the configured prefix; console/static routes use the origin.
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

// --------------------------------------------------------------------- stream

function makeStream(path) {
  const token = process.env.RELAY_AUTH_TOKEN
  const suffix = token ? `?token=${encodeURIComponent(token)}` : ''
  return `${httpBase.origin}${httpBase.prefix}${path}${suffix}`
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
  harness: { root, repo: name => makeRepo(root, name) },
  async thread(missionId, threadId) {
    const reply = await api('GET', `/missions/${missionId}/collaboration`)
    if (!reply.ok) throw new Error(`snapshot: ${JSON.stringify(reply.error)}`)
    return reply.data.threads.find((thread) => thread.id === threadId)
  },
  stream: makeStream,
  collectStream,
  sleep: (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
  outsideWorktreeRoot() {
    return join(root, 'outside-worktrees')
  },
  seed: seeds,
}

// --------------------------------------------------------------------- runner

const only = process.env.RELAY_CASES ? new RegExp(process.env.RELAY_CASES) : null
const outDir = process.env.RELAY_REPORT_DIR
const passed = []
const failures = []
for (const testCase of cases) {
  if (only && !only.test(testCase.id) && !only.test(testCase.capability)) continue
  const state = {}
  for (const step of testCase.steps) {
    const label = `${testCase.id}/${step.id}`
    const started = Date.now()
    try {
      await step.fn(ctx, state)
      const durationMs = Date.now() - started
      passed.push({ caseId: testCase.id, step: step.id, durationMs })
      console.log(`PASS ${label} (${durationMs}ms)`)
    } catch (error) {
      const message = String(error?.stack ?? error).split('\n').slice(0, 6).join('\n    ')
      failures.push({ caseId: testCase.id, capability: testCase.capability, step: step.id, error: message })
      console.log(`FAIL ${label}\n    ${message}`)
      break
    }
  }
}

if (outDir) {
  mkdirSync(outDir, { recursive: true })
  const report = { passed, failures }
  writeFileSync(join(outDir, `${Date.now()}-driver.json`), JSON.stringify(report, null, 2))
}
console.log(`SUMMARY ${passed.length} passed, ${failures.length} failed`)
process.exitCode = passed.length > 0 && failures.length === 0 ? 0 : 1
