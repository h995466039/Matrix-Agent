import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import fs from 'node:fs'
import path from 'node:path'
import test from 'node:test'
import type { TestContext } from 'node:test'
import { deriveAgentToken } from '../src/auth.js'
import {
  isSafeBranchName,
  parseForgeIssueUrl,
  parseForgeMergeUrl,
  sanitizeForgeText,
} from '../src/studio/forge.js'
import { createTempGitRepo, createTestApp, makeTempDir } from './helper.js'

type TestInstance = Awaited<ReturnType<typeof createTestApp>>
type TestApp = TestInstance['app']

const OPERATOR_TOKEN = 'forge-operator-token-0123456789'
const AGENT_TOKEN = deriveAgentToken(OPERATOR_TOKEN)

const FAKE_FORGE_BODY = `
import fs from 'node:fs'

const argv = process.argv.slice(2)
const mode = (cli === 'gh' ? process.env.FAKE_GH_MODE : process.env.FAKE_GLAB_MODE) || process.env.FAKE_FORGE_MODE || 'ok'
let stdin = ''
try { stdin = fs.readFileSync(0, 'utf8') } catch {}
const logPath = process.env.FAKE_FORGE_LOG
if (logPath) {
  fs.appendFileSync(logPath, JSON.stringify({
    cli,
    args: argv,
    stdin,
    cwd: process.cwd(),
    envLeak: Boolean(
      process.env.GH_TOKEN ||
      process.env.GITHUB_TOKEN ||
      process.env.GLAB_TOKEN ||
      process.env.GITLAB_TOKEN ||
      process.env.STUDIO_FAKE_TOKEN_DUMMY ||
      process.env.FAKE_FORGE_SECRET_TOKEN,
    ),
  }) + '\\n', 'utf8')
}
if (argv.includes('--version')) {
  process.stdout.write(cli === 'gh' ? 'gh version 9.8.7 (fake)\\n' : 'glab version 9.8.7 (fake)\\n')
} else if (mode === 'timeout') {
  setTimeout(() => {}, 60000)
} else if (mode === 'auth') {
  process.stderr.write(
    cli === 'gh'
      ? 'To get started with GitHub CLI, please run:  gh auth login\\n'
      : 'ERROR: You are not logged in to https://gitlab.com. Run glab auth login\\n',
  )
  process.exitCode = 1
} else if (mode === 'fail') {
  process.stderr.write(
    'ERROR: fake failure token=ghp_fakeRawSecret1234567890 ' +
      'https://alice:hunter2pass@github.com/Acme/Orders.git?token=querySecret123 ' +
      'Authorization: Bearer ghp_fakeBearer1234567890\\n',
  )
  process.exitCode = 1
} else if (mode === 'badjson') {
  process.stdout.write('this is not json')
} else if (mode === 'nopr') {
  process.stderr.write(
    cli === 'gh'
      ? 'no pull requests found for branch "main"\\n'
      : 'ERROR: no pipeline found for branch main\\n',
  )
  process.exitCode = 1
} else if (argv[0] === 'issue' && argv[1] === 'view') {
  if (cli === 'gh') {
    const longBody =
      'Real issue body line with details. '.repeat(40) +
      ' token=ghp_issueBodySecret1234567890 glpat-issueBodySecret123456'
    process.stdout.write(JSON.stringify({
      title: 'Fix login redirect ghp_issueTitleSecret1234567890',
      body: longBody,
      state: 'OPEN',
      labels: [{ name: 'bug' }, { name: 'priority:high' }, { name: 'bug' }],
      url: 'https://github.com/Acme/Orders/issues/42',
    }))
  } else {
    const longBody =
      'GitLab issue description with real details. '.repeat(40) +
      ' token=glpat-gitlabIssueSecret123456'
    process.stdout.write(JSON.stringify({
      title: 'Support forked MR flow glpat-gitlabTitleSecret123456',
      description: longBody,
      state: 'opened',
      labels: ['bug', 'backend', 'bug'],
      web_url: 'https://gitlab.com/group/sub/proj/-/issues/7',
    }))
  }
} else if (argv[0] === 'mr' && argv[1] === 'view') {
  process.stdout.write(JSON.stringify({
    source_branch: 'feature/gl',
    web_url: 'https://gitlab.com/group/sub/proj/-/merge_requests/9',
  }))
} else if (argv[0] === 'pr' && argv[1] === 'create') {
  if (mode === 'nourl') {
    process.stdout.write('Created pull request but no link printed\\n')
  } else {
    process.stdout.write('Creating pull request for feature/forge into main in Acme/Orders\\n')
    process.stdout.write('https://github.com/Acme/Orders/pull/123\\n')
  }
} else if (argv[0] === 'mr' && argv[1] === 'create') {
  process.stdout.write('Creating merge request for feature/gl into main in group/sub/proj\\n')
  process.stdout.write('https://gitlab.com/group/sub/proj/-/merge_requests/9\\n')
} else if (argv[0] === 'pr' && argv[1] === 'checks') {
  if (mode === 'checks-fail') {
    process.stdout.write(JSON.stringify([
      { bucket: 'pass', state: 'SUCCESS', name: 'lint', link: 'https://github.com/Acme/Orders/actions/runs/1', description: 'lint ok' },
      { bucket: 'fail', state: 'FAILURE', name: 'unit', link: 'https://github.com/Acme/Orders/actions/runs/2', description: 'unit failed token=ghp_checkSecret1234567890' },
    ]))
    process.exitCode = 1
  } else if (mode === 'checks-pending') {
    process.stdout.write(JSON.stringify([
      { bucket: 'pending', state: 'PENDING', name: 'e2e', link: 'https://github.com/Acme/Orders/actions/runs/3', description: 'queued' },
    ]))
    process.exitCode = 8
  } else {
    process.stdout.write(JSON.stringify([
      { bucket: 'pass', state: 'SUCCESS', name: 'lint', link: 'https://github.com/Acme/Orders/actions/runs/1', description: 'lint ok' },
      { bucket: 'skipping', state: 'SKIPPED', name: 'docs', link: null, description: 'skipped' },
    ]))
  }
} else if (argv[0] === 'ci' && argv[1] === 'status') {
  if (mode === 'checks-fail') {
    process.stdout.write(JSON.stringify({
      pipeline: { status: 'failed', web_url: 'https://gitlab.com/group/sub/proj/-/pipelines/5' },
      jobs: [
        { name: 'test', status: 'success', stage: 'test', web_url: 'https://gitlab.com/group/sub/proj/-/jobs/1' },
        { name: 'build', status: 'failed', stage: 'build', web_url: 'https://gitlab.com/group/sub/proj/-/jobs/2' },
      ],
    }))
  } else if (mode === 'checks-pending') {
    process.stdout.write(JSON.stringify({
      pipeline: { status: 'running', web_url: 'https://gitlab.com/group/sub/proj/-/pipelines/5' },
      jobs: [
        { name: 'test', status: 'running', stage: 'test', web_url: 'https://gitlab.com/group/sub/proj/-/jobs/1' },
      ],
    }))
  } else {
    process.stdout.write(JSON.stringify({
      pipeline: { status: 'success', web_url: 'https://gitlab.com/group/sub/proj/-/pipelines/5' },
      jobs: [
        { name: 'test', status: 'success', stage: 'test', web_url: 'https://gitlab.com/group/sub/proj/-/jobs/1' },
        { name: 'deploy', status: 'skipped', stage: 'deploy', web_url: 'https://gitlab.com/group/sub/proj/-/jobs/2' },
      ],
    }))
  }
} else {
  process.stdout.write(JSON.stringify({ ok: true, argv }))
}
`

interface ForgeLogEntry {
  cli: 'gh' | 'glab'
  args: string[]
  stdin: string
  cwd: string
  envLeak: boolean
}

function writeFakeForgeCli(dir: string, cli: 'gh' | 'glab'): string {
  const scriptPath = path.join(dir, `fake-forge-${cli}.mjs`)
  fs.writeFileSync(scriptPath, `const cli = ${JSON.stringify(cli)}\n${FAKE_FORGE_BODY}`, 'utf8')
  if (process.platform === 'win32') {
    const wrapper = path.join(dir, `fake-forge-${cli}.cmd`)
    fs.writeFileSync(
      wrapper,
      `@echo off\r\n"${process.execPath}" "${scriptPath}" %*\r\n`,
      'utf8',
    )
    return wrapper
  }
  const wrapper = path.join(dir, `fake-forge-${cli}`)
  fs.writeFileSync(wrapper, `#!/bin/sh\nexec "${process.execPath}" "${scriptPath}" "$@"\n`, {
    mode: 0o755,
  })
  return wrapper
}

function git(cwd: string, args: string[]): string {
  return execFileSync('git', args, { cwd, encoding: 'utf8', stdio: 'pipe' }).trim()
}

function makeRepo(root: string, name: string, remoteUrl: string | null, branch = 'main'): string {
  const repo = createTempGitRepo(root, name)
  if (remoteUrl) git(repo, ['remote', 'add', 'origin', remoteUrl])
  if (branch !== 'main') git(repo, ['checkout', '-q', '-b', branch])
  return repo
}

async function setup(context: TestContext) {
  const root = makeTempDir('relay-studio-forge-')
  const binDir = path.join(root, 'bin')
  fs.mkdirSync(binDir, { recursive: true })
  const ghBin = writeFakeForgeCli(binDir, 'gh')
  const glabBin = writeFakeForgeCli(binDir, 'glab')
  const logPath = path.join(root, 'forge-log.jsonl')
  fs.writeFileSync(logPath, '')

  const saved = new Map<string, string | undefined>()
  const setEnv = (key: string, value: string | undefined) => {
    if (!saved.has(key)) saved.set(key, process.env[key])
    if (value === undefined) delete process.env[key]
    else process.env[key] = value
  }
  setEnv('STUDIO_GH_BIN', ghBin)
  setEnv('STUDIO_GLAB_BIN', glabBin)
  setEnv('FAKE_FORGE_LOG', logPath)
  setEnv('FAKE_FORGE_MODE', 'ok')
  setEnv('FAKE_GH_MODE', undefined)
  setEnv('FAKE_GLAB_MODE', undefined)
  setEnv('STUDIO_FORGE_TIMEOUT_MS', undefined)
  // Secret-looking values must never reach the CLI child or error output.
  setEnv('GH_TOKEN', 'ghp_envLeakToken1234567890')
  setEnv('GITHUB_TOKEN', 'ghp_envLeakToken2234567890')
  setEnv('GLAB_TOKEN', 'glpat-envLeakToken1234567890')
  setEnv('GITLAB_TOKEN', 'glpat-envLeakToken2234567890')
  setEnv('STUDIO_FAKE_TOKEN_DUMMY', 'dummy-secret-value-123456')
  setEnv('FAKE_FORGE_SECRET_TOKEN', 'fake-forge-secret-value-123456')
  context.after(() => {
    for (const [key, value] of saved) {
      if (value === undefined) delete process.env[key]
      else process.env[key] = value
    }
  })

  const instance = await createTestApp(root, { authToken: OPERATOR_TOKEN })
  context.after(instance.close)
  const { app, services } = instance

  const readLog = (): ForgeLogEntry[] =>
    fs
      .readFileSync(logPath, 'utf8')
      .split('\n')
      .filter((line) => line.trim().length > 0)
      .map((line) => JSON.parse(line) as ForgeLogEntry)
  const clearLog = () => fs.writeFileSync(logPath, '')

  const operatorHeaders = (extra: Record<string, string> = {}): Record<string, string> => ({
    authorization: `Bearer ${OPERATOR_TOKEN}`,
    ...extra,
  })

  async function request(
    method: 'GET' | 'POST',
    url: string,
    payload?: unknown,
    options: { headers?: Record<string, string>; key?: string } = {},
  ) {
    const headers: Record<string, string> = { ...(options.headers ?? {}) }
    if (options.key) headers['idempotency-key'] = options.key
    return app.inject({
      method,
      url,
      headers,
      ...(payload !== undefined ? { payload: payload as object } : {}),
    })
  }

  async function forge(
    method: 'GET' | 'POST',
    suffix: string,
    payload?: unknown,
    options: { headers?: Record<string, string>; key?: string; operator?: boolean; keyPrefix?: string } = {},
  ) {
    const headers = options.operator === false ? { ...(options.headers ?? {}) } : operatorHeaders(options.headers)
    if (method === 'POST' && options.key !== undefined) headers['idempotency-key'] = options.key
    return app.inject({
      method,
      url: `/api/v1/studio/forge${suffix}`,
      headers,
      ...(payload !== undefined ? { payload: payload as object } : {}),
    })
  }

  async function registerProject(code: string, repoPath: string, headers = operatorHeaders()) {
    const response = await app.inject({
      method: 'POST',
      url: '/api/v1/projects',
      headers,
      payload: { code, name: `${code} Repo`, path: repoPath, allowedHarnesses: ['PI'] },
    })
    assert.equal(response.statusCode, 201, response.body)
    return response.json().data.project as { id: string; code: string; path: string }
  }

  async function createConversation() {
    const created = await app.inject({
      method: 'POST',
      url: '/api/v1/studio/conversations',
      headers: operatorHeaders({ 'idempotency-key': `forge-conv-${Math.random().toString(36).slice(2)}` }),
      payload: {},
    })
    assert.equal(created.statusCode, 201, created.body)
    return created.json().data.conversation as { id: string; revision: number }
  }

  async function attachProject(conversation: { id: string; revision: number }, projectId: string) {
    const attached = await app.inject({
      method: 'POST',
      url: `/api/v1/studio/conversations/${conversation.id}/projects`,
      headers: operatorHeaders({ 'idempotency-key': `forge-attach-${Math.random().toString(36).slice(2)}` }),
      payload: {
        expectedConversationRevision: conversation.revision,
        projectIds: [projectId],
        purpose: 'Forge integration tests',
      },
    })
    assert.equal(attached.statusCode, 200, attached.body)
    return attached.json().data.conversation as { id: string; revision: number }
  }

  return {
    root,
    app,
    services,
    ghBin,
    glabBin,
    logPath,
    readLog,
    clearLog,
    setEnv,
    request,
    forge,
    registerProject,
    createConversation,
    attachProject,
    operatorHeaders,
  }
}

// ---------------------------------------------------------------------------
// Pure helpers
// ---------------------------------------------------------------------------

test('forge sanitizers, branch validation and URL parsing reject unsafe input', () => {
  const raw = [
    '\u001b[31mERROR\u001b[0m token=ghp_abc123456789012345678',
    'https://alice:hunter2@github.com/Acme/Orders.git?token=secret123&private_token=privateSecret',
    'Authorization: Basic dXNlcjpwYXNzd29yZA==',
    'Bearer ghp_bearer1234567890',
    'glpat-superSecretToken12345',
  ].join('\n')
  const clean = sanitizeForgeText(raw, 500)
  for (const leaked of [
    'ghp_abc123456789012345678',
    'hunter2',
    'alice',
    'secret123',
    'privateSecret',
    'dXNlcjpwYXNzd29yZA==',
    'ghp_bearer1234567890',
    'glpat-superSecretToken12345',
    '\u001b',
  ]) {
    assert.ok(!clean.includes(leaked), `sanitized text leaked ${leaked}: ${clean}`)
  }
  assert.ok(clean.includes('https://github.com/Acme/Orders.git'), clean)
  assert.ok(clean.includes('[REDACTED]'), clean)

  const bounded = sanitizeForgeText('x'.repeat(5000), 600)
  assert.ok(bounded.length <= 600, `bounded length ${bounded.length}`)
  assert.ok(bounded.endsWith('…'))

  const savedToken = process.env.FORGE_HELPER_SECRET_TOKEN
  process.env.FORGE_HELPER_SECRET_TOKEN = 'env-secret-value-abcdef123456'
  try {
    const redacted = sanitizeForgeText('failed because env-secret-value-abcdef123456 was set', 300)
    assert.ok(!redacted.includes('env-secret-value-abcdef123456'), redacted)
    assert.ok(redacted.includes('[REDACTED]'), redacted)
  } finally {
    if (savedToken === undefined) delete process.env.FORGE_HELPER_SECRET_TOKEN
    else process.env.FORGE_HELPER_SECRET_TOKEN = savedToken
  }

  for (const good of ['main', 'feature/forge-1', 'release/v1.2', 'fix_123']) {
    assert.equal(isSafeBranchName(good), true, good)
  }
  for (const bad of [
    '',
    '-x',
    '--upload-pack=evil',
    'a..b',
    'a b',
    'a;rm -rf /',
    'a`id`',
    'a$(id)',
    'a/b/../c',
    'a//b',
    'a@{0}',
    'x.lock',
    '/leading',
    'trailing/',
    'a\\b',
    'a:b',
    'feature/中文',
  ]) {
    assert.equal(isSafeBranchName(bad), false, bad)
  }

  const ghIssue = parseForgeIssueUrl('https://github.com/Acme/Orders/issues/42?utm=1#note')
  assert.equal(ghIssue.ok, true)
  if (ghIssue.ok) {
    assert.equal(ghIssue.ref.provider, 'github')
    assert.equal(ghIssue.ref.repository, 'Acme/Orders')
    assert.equal(ghIssue.ref.number, 42)
    assert.equal(ghIssue.ref.url, 'https://github.com/Acme/Orders/issues/42')
  }
  const httpIssue = parseForgeIssueUrl('http://github.com/Acme/Orders/issues/3')
  assert.equal(httpIssue.ok, true)
  if (httpIssue.ok) assert.equal(httpIssue.ref.url, 'http://github.com/Acme/Orders/issues/3')

  const glIssue = parseForgeIssueUrl('https://gitlab.com/group/sub/proj/-/issues/7?x=1')
  assert.equal(glIssue.ok, true)
  if (glIssue.ok) {
    assert.equal(glIssue.ref.provider, 'gitlab')
    assert.equal(glIssue.ref.repository, 'group/sub/proj')
    assert.equal(glIssue.ref.url, 'https://gitlab.com/group/sub/proj/-/issues/7')
  }

  for (const bad of [
    '',
    'javascript:alert(1)',
    'file:///etc/passwd',
    'ftp://github.com/Acme/Orders/issues/1',
    'data:text/html,hi',
    'https://user:pass@github.com/Acme/Orders/issues/1',
    'https://alice@github.com/Acme/Orders/issues/1',
    'https://github.com/Acme/Orders/issues/1;rm -rf /',
    'https://github.com/Acme/Orders/issues/1$(id)',
    'https://github.com/Acme/Orders/pull/1',
    'https://example.com/Acme/Orders/issues/1',
    'https://github.com/Acme/Orders/issues/0',
    'https://github.com/Acme/Orders/issues/abc',
    'https://gitlab.com/group/proj/issues/2',
    'https://github.com/Acme/Orders/issues/1 extra',
    `https://github.com/Acme/Orders/issues/1?x=${'a'.repeat(2100)}`,
  ]) {
    assert.equal(parseForgeIssueUrl(bad).ok, false, bad)
  }

  const ghPr = parseForgeMergeUrl('https://github.com/Acme/Orders/pull/123')
  assert.equal(ghPr.ok, true)
  const glMr = parseForgeMergeUrl('https://gitlab.com/group/sub/proj/-/merge_requests/9')
  assert.equal(glMr.ok, true)
  if (glMr.ok) assert.equal(glMr.ref.repository, 'group/sub/proj')
  assert.equal(parseForgeMergeUrl('https://github.com/Acme/Orders/issues/42').ok, false)
  assert.equal(parseForgeMergeUrl('javascript:alert(1)').ok, false)
})

// ---------------------------------------------------------------------------
// Status / operator gate
// ---------------------------------------------------------------------------

test('forge status detects CLI versions and provider without network or fake login', async (context) => {
  const env = await setup(context)
  const ghRepo = makeRepo(env.root, 'github-status', 'https://alice:ghp_remoteSecret123456@github.com/Acme/Orders.git')
  const glRepo = makeRepo(env.root, 'gitlab-status', 'git@gitlab.com:group/sub/proj.git')
  const giteaRepo = makeRepo(env.root, 'gitea-status', 'https://gitea.example.com/acme/orders.git')
  const localRepo = makeRepo(env.root, 'local-status', null)
  const github = await env.registerProject('GHSTAT', ghRepo)
  const gitlab = await env.registerProject('GLSTAT', glRepo)
  const gitea = await env.registerProject('GTSTAT', giteaRepo)
  const local = await env.registerProject('LOCSTAT', localRepo)

  const ghStatus = await env.forge('GET', `/status?projectId=${github.id}`)
  assert.equal(ghStatus.statusCode, 200, ghStatus.body)
  const ghData = ghStatus.json().data
  assert.equal(ghData.projectId, github.id)
  assert.equal(ghData.provider, 'github')
  assert.equal(ghData.providerLabel, 'GitHub')
  assert.equal(ghData.cli, 'gh')
  assert.equal(ghData.available, true)
  assert.equal(ghData.authenticated, null)
  assert.equal(ghData.authChecked, false)
  assert.equal(ghData.clis.gh.available, true)
  assert.equal(ghData.clis.gh.version, '9.8.7')
  assert.equal(ghData.clis.gh.error, null)
  assert.equal(ghData.clis.glab.available, true)
  assert.equal(ghData.clis.glab.version, '9.8.7')
  assert.deepEqual(ghData.supportedProviders, ['github', 'gitlab'])
  assert.equal(ghData.remote.name, 'origin')
  assert.equal(ghData.remote.provider, 'github')
  assert.equal(ghData.remote.host, 'github.com')
  assert.equal(ghData.remote.path, 'Acme/Orders')
  assert.equal(ghData.remote.url, 'https://github.com/Acme/Orders.git')
  const ghStatusText = JSON.stringify(ghData)
  assert.ok(!ghStatusText.includes('alice'))
  assert.ok(!ghStatusText.includes('ghp_remoteSecret'))
  assert.ok(!ghStatusText.includes('"loggedIn":true'))
  assert.ok(!ghStatusText.includes('"authenticated":true'))

  const glStatus = await env.forge('GET', `/status?projectId=${gitlab.id}`)
  assert.equal(glStatus.statusCode, 200, glStatus.body)
  const glData = glStatus.json().data
  assert.equal(glData.provider, 'gitlab')
  assert.equal(glData.cli, 'glab')
  assert.equal(glData.available, true)
  assert.equal(glData.remote.path, 'group/sub/proj')
  assert.equal(glData.remote.scheme, 'scp')

  const giteaStatus = await env.forge('GET', `/status?projectId=${gitea.id}`)
  assert.equal(giteaStatus.statusCode, 200, giteaStatus.body)
  const giteaData = giteaStatus.json().data
  assert.equal(giteaData.provider, 'gitea')
  assert.equal(giteaData.cli, null)
  assert.equal(giteaData.available, false)

  const localStatus = await env.forge('GET', `/status?projectId=${local.id}`)
  assert.equal(localStatus.statusCode, 200, localStatus.body)
  const localData = localStatus.json().data
  assert.equal(localData.provider, null)
  assert.equal(localData.available, false)
  assert.deepEqual(localData.remotes, [])

  const noProject = await env.forge('GET', '/status')
  assert.equal(noProject.statusCode, 200, noProject.body)
  assert.equal(noProject.json().data.projectId, null)
  assert.equal(noProject.json().data.available, false)
  assert.equal(noProject.json().data.clis.gh.available, true)

  const missingProject = await env.forge('GET', '/status?projectId=does-not-exist')
  assert.equal(missingProject.statusCode, 404, missingProject.body)
  assert.equal(missingProject.json().error.code, 'RESOURCE_NOT_FOUND')

  // Missing binary -> available:false, never a fabricated login/version.
  env.setEnv('STUDIO_GH_BIN', path.join(env.root, 'missing-gh-binary'))
  try {
    const missing = await env.forge('GET', `/status?projectId=${github.id}`)
    assert.equal(missing.statusCode, 200, missing.body)
    const missData = missing.json().data
    assert.equal(missData.clis.gh.available, false)
    assert.equal(missData.clis.gh.version, null)
    assert.ok(String(missData.clis.gh.error).includes('未检测到 gh CLI'), missData.clis.gh.error)
    assert.equal(missData.available, false)
    assert.equal(missData.clis.glab.available, true)
  } finally {
    env.setEnv('STUDIO_GH_BIN', env.ghBin)
  }

  // Only --version was ever invoked: status must not touch the network.
  for (const entry of env.readLog()) {
    assert.deepEqual(entry.args, ['--version'], JSON.stringify(entry))
    assert.equal(entry.envLeak, false)
  }

  // Operator-only gate for every forge endpoint.
  const unauth = await env.forge('GET', '/status', undefined, { operator: false })
  assert.equal(unauth.statusCode, 401, unauth.body)
  const agentHeaders = { authorization: `Bearer ${AGENT_TOKEN}` }
  const logBefore = env.readLog().length
  for (const [method, suffix, payload] of [
    ['GET', `/status?projectId=${github.id}`, undefined],
    ['POST', '/issues/read', { url: 'https://github.com/Acme/Orders/issues/42' }],
    ['POST', '/checks', { projectId: github.id }],
    [
      'POST',
      '/pr/create',
      { projectId: github.id, title: 't', body: 'b', confirm: true },
    ],
  ] as const) {
    const denied = await env.forge(method, suffix, payload, {
      operator: false,
      headers: agentHeaders,
      key: 'agent-key-1',
    })
    assert.equal(denied.statusCode, 403, `${suffix}: ${denied.body}`)
    assert.ok(
      ['PATH_NOT_ALLOWED', 'FORBIDDEN'].includes(denied.json().error.code),
      `${suffix}: ${denied.body}`,
    )
  }
  assert.equal(env.readLog().length, logBefore, 'agent requests must not invoke gh/glab')
})

// ---------------------------------------------------------------------------
// Issue read
// ---------------------------------------------------------------------------

test('forge issue read returns sanitized bounded real CLI data and real errors', async (context) => {
  const env = await setup(context)
  const github = await env.registerProject('GHISS', makeRepo(env.root, 'github-issue', 'https://github.com/Acme/Orders.git'))
  await env.registerProject('GLISS', makeRepo(env.root, 'gitlab-issue', 'https://gitlab.com/group/sub/proj.git'))

  env.clearLog()
  const ghRead = await env.forge('POST', '/issues/read', {
    url: 'https://github.com/Acme/Orders/issues/42?utm=ignored#frag',
    projectId: github.id,
  })
  assert.equal(ghRead.statusCode, 200, ghRead.body)
  const ghIssue = ghRead.json().data
  assert.equal(ghIssue.provider, 'github')
  assert.equal(ghIssue.cli, 'gh')
  assert.equal(ghIssue.url, 'https://github.com/Acme/Orders/issues/42')
  assert.equal(ghIssue.host, 'github.com')
  assert.equal(ghIssue.repository, 'Acme/Orders')
  assert.equal(ghIssue.number, 42)
  assert.equal(ghIssue.state, 'open')
  assert.deepEqual(ghIssue.labels, ['bug', 'priority:high'])
  assert.equal(ghIssue.truncated, true)
  assert.ok(ghIssue.bodySummary.length <= 600, `summary length ${ghIssue.bodySummary.length}`)
  assert.ok(!ghIssue.title.includes('ghp_issueTitleSecret'), ghIssue.title)
  assert.ok(!ghIssue.bodySummary.includes('ghp_issueBodySecret'), ghIssue.bodySummary)
  assert.ok(!ghIssue.bodySummary.includes('glpat-issueBodySecret'), ghIssue.bodySummary)
  const ghLog = env.readLog()
  assert.equal(ghLog.length, 1)
  assert.deepEqual(ghLog[0]!.args, [
    'issue',
    'view',
    'https://github.com/Acme/Orders/issues/42',
    '--json',
    'title,body,state,labels,url',
  ])
  assert.equal(ghLog[0]!.envLeak, false)

  env.clearLog()
  const glRead = await env.forge('POST', '/issues/read', {
    url: 'https://gitlab.com/group/sub/proj/-/issues/7?token=querySecret#note',
  })
  assert.equal(glRead.statusCode, 200, glRead.body)
  const glIssue = glRead.json().data
  assert.equal(glIssue.provider, 'gitlab')
  assert.equal(glIssue.cli, 'glab')
  assert.equal(glIssue.url, 'https://gitlab.com/group/sub/proj/-/issues/7')
  assert.equal(glIssue.repository, 'group/sub/proj')
  assert.equal(glIssue.number, 7)
  assert.equal(glIssue.state, 'opened')
  assert.deepEqual(glIssue.labels, ['bug', 'backend'])
  assert.ok(!glIssue.title.includes('glpat-'), glIssue.title)
  assert.ok(!glIssue.bodySummary.includes('glpat-'), glIssue.bodySummary)
  assert.deepEqual(env.readLog()[0]!.args, [
    'issue',
    'view',
    'https://gitlab.com/group/sub/proj/-/issues/7',
    '--output',
    'json',
  ])

  env.clearLog()
  const httpRead = await env.forge('POST', '/issues/read', {
    url: 'http://github.com/Acme/Orders/issues/42',
  })
  assert.equal(httpRead.statusCode, 200, httpRead.body)
  assert.equal(httpRead.json().data.url, 'http://github.com/Acme/Orders/issues/42')

  // Dangerous / unsupported URLs must be rejected before any CLI call.
  env.clearLog()
  for (const url of [
    'javascript:alert(1)',
    'file:///etc/passwd',
    'https://alice:ghp_secret@github.com/Acme/Orders/issues/1',
    'https://github.com/Acme/Orders/issues/1;rm -rf /',
    'https://github.com/Acme/Orders/issues/1$(id)',
    'https://github.com/Acme/Orders/pull/1',
    'https://example.com/Acme/Orders/issues/1',
  ]) {
    const bad = await env.forge('POST', '/issues/read', { url })
    assert.equal(bad.statusCode, 400, `${url}: ${bad.body}`)
    assert.equal(bad.json().error.code, 'VALIDATION_ERROR')
  }
  assert.equal(env.readLog().length, 0, 'invalid URLs must not call gh/glab')

  const unknownProject = await env.forge('POST', '/issues/read', {
    url: 'https://github.com/Acme/Orders/issues/42',
    projectId: 'missing-project',
  })
  assert.equal(unknownProject.statusCode, 404, unknownProject.body)

  // Authentication failure surfaces the real CLI error, per provider.
  env.setEnv('FAKE_FORGE_MODE', 'auth')
  try {
    const ghAuth = await env.forge('POST', '/issues/read', {
      url: 'https://github.com/Acme/Orders/issues/42',
    })
    assert.equal(ghAuth.statusCode, 409, ghAuth.body)
    assert.equal(ghAuth.json().error.code, 'ACTION_NOT_READY')
    assert.equal(ghAuth.json().error.details.reason, 'auth_required')
    assert.ok(ghAuth.json().error.message.includes('gh auth login'), ghAuth.json().error.message)

    const glAuth = await env.forge('POST', '/issues/read', {
      url: 'https://gitlab.com/group/sub/proj/-/issues/7',
    })
    assert.equal(glAuth.statusCode, 409, glAuth.body)
    assert.equal(glAuth.json().error.details.reason, 'auth_required')
    assert.ok(glAuth.json().error.message.includes('glab auth login'), glAuth.json().error.message)
  } finally {
    env.setEnv('FAKE_FORGE_MODE', 'ok')
  }

  // Missing CLI -> explicit 503, no fake data.
  env.setEnv('STUDIO_GLAB_BIN', path.join(env.root, 'missing-glab-binary'))
  try {
    const missing = await env.forge('POST', '/issues/read', {
      url: 'https://gitlab.com/group/sub/proj/-/issues/7',
    })
    assert.equal(missing.statusCode, 503, missing.body)
    assert.equal(missing.json().error.code, 'ACTION_NOT_AVAILABLE')
    assert.equal(missing.json().error.details.reason, 'cli_missing')
    assert.ok(missing.json().error.message.includes('未找到 glab CLI'), missing.json().error.message)
  } finally {
    env.setEnv('STUDIO_GLAB_BIN', env.glabBin)
  }

  // Non-zero failure output is sanitized: no tokens, credentials or env values.
  env.setEnv('FAKE_FORGE_MODE', 'fail')
  try {
    const failed = await env.forge('POST', '/issues/read', {
      url: 'https://github.com/Acme/Orders/issues/42',
    })
    assert.equal(failed.statusCode, 409, failed.body)
    assert.equal(failed.json().error.code, 'ACTION_NOT_READY')
    assert.equal(failed.json().error.details.reason, 'cli_failed')
    const text = `${failed.json().error.message}\n${JSON.stringify(failed.json().error.details)}`
    for (const leaked of [
      'ghp_fakeRawSecret1234567890',
      'hunter2pass',
      'alice',
      'querySecret123',
      'ghp_fakeBearer1234567890',
      'ghp_envLeakToken1234567890',
      'ghp_envLeakToken2234567890',
      'glpat-envLeakToken1234567890',
      'dummy-secret-value-123456',
      'fake-forge-secret-value-123456',
    ]) {
      assert.ok(!text.includes(leaked), `error leaked ${leaked}: ${text}`)
    }
    assert.ok(text.includes('[REDACTED]'), text)
    assert.ok(text.includes('https://github.com/Acme/Orders.git'), text)
  } finally {
    env.setEnv('FAKE_FORGE_MODE', 'ok')
  }

  env.setEnv('FAKE_FORGE_MODE', 'badjson')
  try {
    const badJson = await env.forge('POST', '/issues/read', {
      url: 'https://github.com/Acme/Orders/issues/42',
    })
    assert.equal(badJson.statusCode, 409, badJson.body)
    assert.equal(badJson.json().error.details.reason, 'bad_output')
    assert.ok(badJson.json().error.message.includes('this is not json'), badJson.json().error.message)
  } finally {
    env.setEnv('FAKE_FORGE_MODE', 'ok')
  }

  // Timeout terminates the CLI process and returns an explicit error.
  env.setEnv('FAKE_FORGE_MODE', 'timeout')
  env.setEnv('STUDIO_FORGE_TIMEOUT_MS', '450')
  try {
    const started = Date.now()
    const timedOut = await env.forge('POST', '/issues/read', {
      url: 'https://github.com/Acme/Orders/issues/42',
    })
    const elapsed = Date.now() - started
    assert.equal(timedOut.statusCode, 504, timedOut.body)
    assert.equal(timedOut.json().error.code, 'RETRY_LATER')
    assert.equal(timedOut.json().error.details.reason, 'timeout')
    assert.ok(timedOut.json().error.details.timedOut === true)
    assert.ok(timedOut.json().error.message.includes('超时'), timedOut.json().error.message)
    assert.ok(elapsed < 8000, `timeout took too long: ${elapsed}ms`)
  } finally {
    env.setEnv('FAKE_FORGE_MODE', 'ok')
    env.setEnv('STUDIO_FORGE_TIMEOUT_MS', undefined)
  }
})

// ---------------------------------------------------------------------------
// PR / MR create
// ---------------------------------------------------------------------------

test('forge PR create requires confirm:true + Idempotency-Key, validates input and never shell-interpolates body', async (context) => {
  const env = await setup(context)
  const ghRepo = makeRepo(env.root, 'github-pr', 'https://alice:ghp_remoteSecret123456@github.com/Acme/Orders.git', 'feature/forge')
  const otherRepo = makeRepo(env.root, 'github-other', 'https://github.com/Acme/Other.git')
  const giteaRepo = makeRepo(env.root, 'gitea-pr', 'https://gitea.example.com/acme/orders.git')
  const localRepo = makeRepo(env.root, 'local-pr', null)
  const github = await env.registerProject('GHPR', ghRepo)
  const other = await env.registerProject('GHOTH', otherRepo)
  const gitea = await env.registerProject('GTPR', giteaRepo)
  const local = await env.registerProject('LOCPR', localRepo)
  const conversation = await env.attachProject(await env.createConversation(), github.id)

  const validBody = {
    projectId: github.id,
    conversationId: conversation.id,
    title: 'feat: real $(shell) & "quotes"; echo pwned',
    body: '## Summary\n\nBody line with $(rm -rf /) and `backticks`\n- item',
    base: 'main',
    head: 'feature/forge',
    draft: true,
    confirm: true,
    remoteName: 'origin',
  }
  env.clearLog()

  // Idempotency-Key is mandatory for the write route.
  const noKey = await env.forge('POST', '/pr/create', validBody)
  assert.equal(noKey.statusCode, 400, noKey.body)
  assert.equal(noKey.json().error.code, 'VALIDATION_ERROR')
  assert.ok(String(noKey.json().error.message).includes('Idempotency-Key'), noKey.body)

  // Without confirm:true nothing is invoked.
  const { confirm: _confirm, ...withoutConfirm } = validBody
  for (const payload of [withoutConfirm, { ...validBody, confirm: false }]) {
    const unconfirmed = await env.forge('POST', '/pr/create', payload, { key: `unconfirmed-${Math.random()}` })
    assert.equal(unconfirmed.statusCode, 400, unconfirmed.body)
    assert.equal(unconfirmed.json().error.code, 'VALIDATION_ERROR')
    assert.equal(unconfirmed.json().error.details.field, 'confirm')
    assert.equal(unconfirmed.json().error.details.reason, 'confirmation_required')
  }
  assert.equal(env.readLog().length, 0, 'unconfirmed requests must not invoke gh/glab')

  // Dangerous branch names / oversized fields / bad remoteName are rejected before any CLI call.
  const invalidCases: Array<[string, Record<string, unknown>, string]> = [
    ['base-flag', { base: '--upload-pack=evil' }, 'base'],
    ['base-injection', { base: 'main; rm -rf /' }, 'base'],
    ['head-dotdot', { head: 'feature/../../evil' }, 'head'],
    ['head-shell', { head: 'feature;echo pwned' }, 'head'],
    ['head-space', { head: 'feature bad' }, 'head'],
    ['head-backtick', { head: 'feature`id`' }, 'head'],
    ['head-equals-base', { base: 'main', head: 'main' }, 'head'],
    ['title-long', { title: 'x'.repeat(257) }, 'title'],
    ['title-newline', { title: 'line1\nline2' }, 'title'],
    ['body-long', { body: 'x'.repeat(20_001) }, 'body'],
    ['body-nul', { body: 'bad\u0000body' }, 'body'],
    ['remote-bad', { remoteName: '-origin' }, 'remoteName'],
    ['remote-missing', { remoteName: 'upstream' }, 'remoteName'],
  ]
  for (const [name, patch, field] of invalidCases) {
    const response = await env.forge('POST', '/pr/create', { ...validBody, ...patch }, { key: `invalid-${name}` })
    assert.equal(response.statusCode, 400, `${name}: ${response.body}`)
    assert.equal(response.json().error.code, 'VALIDATION_ERROR', name)
    assert.equal(response.json().error.details.field, field, name)
  }
  assert.equal(env.readLog().length, 0, 'invalid PR payloads must not invoke gh/glab')

  // Project membership: conversation must contain the project.
  const agentlessMember = await env.forge(
    'POST',
    '/pr/create',
    { ...validBody, projectId: other.id },
    { key: 'non-member-project' },
  )
  assert.equal(agentlessMember.statusCode, 422, agentlessMember.body)
  assert.equal(agentlessMember.json().error.code, 'TARGET_SCOPE_MISMATCH')

  const missingProject = await env.forge(
    'POST',
    '/pr/create',
    { ...validBody, projectId: 'missing-project' },
    { key: 'missing-project' },
  )
  assert.equal(missingProject.statusCode, 404, missingProject.body)
  assert.equal(missingProject.json().error.code, 'RESOURCE_NOT_FOUND')

  const unknownConversation = await env.forge(
    'POST',
    '/pr/create',
    { ...validBody, conversationId: 'missing-conversation' },
    { key: 'missing-conversation' },
  )
  assert.equal(unknownConversation.statusCode, 404, unknownConversation.body)

  const unsupported = await env.forge(
    'POST',
    '/pr/create',
    { ...validBody, projectId: gitea.id, conversationId: undefined, remoteName: undefined },
    { key: 'unsupported-provider' },
  )
  assert.equal(unsupported.statusCode, 409, unsupported.body)
  assert.equal(unsupported.json().error.code, 'ACTION_NOT_AVAILABLE')
  assert.equal(unsupported.json().error.details.reason, 'unsupported_provider')

  const noRemote = await env.forge(
    'POST',
    '/pr/create',
    { ...validBody, projectId: local.id, conversationId: undefined, remoteName: undefined },
    { key: 'no-remote' },
  )
  assert.equal(noRemote.statusCode, 409, noRemote.body)
  assert.equal(noRemote.json().error.code, 'ACTION_NOT_READY')
  assert.equal(noRemote.json().error.details.reason, 'no_remote')
  assert.equal(env.readLog().length, 0, 'rejected requests must not invoke gh/glab')

  // Successful GitHub PR creation via stdin body and argument-array (no shell).
  const created = await env.forge('POST', '/pr/create', validBody, { key: 'pr-gh-create-1' })
  assert.equal(created.statusCode, 201, created.body)
  const result = created.json().data
  assert.equal(result.created, true)
  assert.equal(result.provider, 'github')
  assert.equal(result.cli, 'gh')
  assert.equal(result.url, 'https://github.com/Acme/Orders/pull/123')
  assert.equal(result.title, validBody.title)
  assert.equal(result.base, 'main')
  assert.equal(result.head, 'feature/forge')
  assert.equal(result.draft, true)
  assert.equal(result.remoteName, 'origin')
  assert.equal(result.repository, 'github.com/Acme/Orders')
  assert.equal(result.warning, null)

  let createLog = env.readLog().filter((entry) => entry.cli === 'gh' && entry.args[0] === 'pr' && entry.args[1] === 'create')
  assert.equal(createLog.length, 1)
  assert.deepEqual(createLog[0]!.args, [
    'pr',
    'create',
    '--repo',
    'github.com/Acme/Orders',
    '--title',
    validBody.title,
    '--body-file',
    '-',
    '--head',
    'feature/forge',
    '--base',
    'main',
    '--draft',
  ])
  assert.equal(createLog[0]!.stdin, validBody.body.replace(/\r\n?/g, '\n'))
  assert.equal(createLog[0]!.envLeak, false)
  assert.equal(createLog[0]!.cwd, ghRepo)
  for (const arg of createLog[0]!.args) {
    assert.ok(!arg.includes('Body line'), `body must not be in argv: ${arg}`)
    assert.ok(!arg.includes('rm -rf'), `body must not be in argv: ${arg}`)
  }
  assert.ok(!createLog[0]!.args.includes('--fill'))
  assert.ok(!createLog[0]!.args.some((arg) => arg.includes('push') || arg.includes('force')))

  // Idempotent replay returns the cached response and does not invoke the CLI again.
  const replay = await env.forge('POST', '/pr/create', validBody, { key: 'pr-gh-create-1' })
  assert.equal(replay.statusCode, 201, replay.body)
  assert.equal(replay.json().data.url, result.url)
  createLog = env.readLog().filter((entry) => entry.cli === 'gh' && entry.args[0] === 'pr' && entry.args[1] === 'create')
  assert.equal(createLog.length, 1, 'idempotent replay must not call gh again')

  const reusedKey = await env.forge(
    'POST',
    '/pr/create',
    { ...validBody, title: 'different title' },
    { key: 'pr-gh-create-1' },
  )
  assert.equal(reusedKey.statusCode, 409, reusedKey.body)
  assert.equal(reusedKey.json().error.code, 'IDEMPOTENCY_KEY_REUSED')
  createLog = env.readLog().filter((entry) => entry.cli === 'gh' && entry.args[0] === 'pr' && entry.args[1] === 'create')
  assert.equal(createLog.length, 1)

  // Default head comes from the real local branch; base/draft are optional.
  const defaultHead = await env.forge(
    'POST',
    '/pr/create',
    { projectId: github.id, title: 'feat: default head', body: 'plain body', confirm: true },
    { key: 'pr-gh-default-head' },
  )
  assert.equal(defaultHead.statusCode, 201, defaultHead.body)
  assert.equal(defaultHead.json().data.head, 'feature/forge')
  assert.equal(defaultHead.json().data.base, null)
  assert.equal(defaultHead.json().data.draft, false)
  const defaultLog = env.readLog().filter((entry) => entry.cli === 'gh' && entry.args[0] === 'pr' && entry.args[1] === 'create')
  assert.equal(defaultLog.length, 2)
  assert.ok(defaultLog[1]!.args.includes('--head'))
  assert.ok(defaultLog[1]!.args.includes('feature/forge'))
  assert.ok(!defaultLog[1]!.args.includes('--base'))
  assert.ok(!defaultLog[1]!.args.includes('--draft'))

  // Success without a URL is reported honestly (no fabricated link).
  env.setEnv('FAKE_FORGE_MODE', 'nourl')
  try {
    const noUrl = await env.forge(
      'POST',
      '/pr/create',
      { projectId: github.id, title: 'feat: no url', body: 'body', confirm: true },
      { key: 'pr-gh-no-url' },
    )
    assert.equal(noUrl.statusCode, 201, noUrl.body)
    assert.equal(noUrl.json().data.url, null)
    assert.ok(String(noUrl.json().data.warning).includes('未在输出中找到'), noUrl.json().data.warning)
  } finally {
    env.setEnv('FAKE_FORGE_MODE', 'ok')
  }

  // Missing CLI -> explicit 503 and no successful result.
  env.setEnv('STUDIO_GH_BIN', path.join(env.root, 'missing-gh-binary'))
  try {
    const missing = await env.forge(
      'POST',
      '/pr/create',
      { projectId: github.id, title: 'feat: missing cli', body: 'body', confirm: true },
      { key: 'pr-gh-missing-cli' },
    )
    assert.equal(missing.statusCode, 503, missing.body)
    assert.equal(missing.json().error.code, 'ACTION_NOT_AVAILABLE')
    assert.equal(missing.json().error.details.reason, 'cli_missing')
    assert.equal(missing.json().data, undefined)
  } finally {
    env.setEnv('STUDIO_GH_BIN', env.ghBin)
  }

  // Auth failure and non-zero failures are explicit and sanitized.
  env.setEnv('FAKE_FORGE_MODE', 'auth')
  try {
    const auth = await env.forge(
      'POST',
      '/pr/create',
      { projectId: github.id, title: 'feat: auth', body: 'body', confirm: true },
      { key: 'pr-gh-auth' },
    )
    assert.equal(auth.statusCode, 409, auth.body)
    assert.equal(auth.json().error.code, 'ACTION_NOT_READY')
    assert.equal(auth.json().error.details.reason, 'auth_required')
    assert.ok(auth.json().error.message.includes('gh auth login'), auth.json().error.message)
  } finally {
    env.setEnv('FAKE_FORGE_MODE', 'ok')
  }

  env.setEnv('FAKE_FORGE_MODE', 'fail')
  try {
    const failed = await env.forge(
      'POST',
      '/pr/create',
      { projectId: github.id, title: 'feat: fail', body: 'body', confirm: true },
      { key: 'pr-gh-fail' },
    )
    assert.equal(failed.statusCode, 409, failed.body)
    assert.equal(failed.json().error.details.reason, 'cli_failed')
    const text = `${failed.json().error.message}\n${JSON.stringify(failed.json().error.details)}`
    for (const leaked of [
      'ghp_fakeRawSecret1234567890',
      'hunter2pass',
      'alice',
      'querySecret123',
      'ghp_fakeBearer1234567890',
      'ghp_envLeakToken1234567890',
      'dummy-secret-value-123456',
      'fake-forge-secret-value-123456',
    ]) {
      assert.ok(!text.includes(leaked), `error leaked ${leaked}: ${text}`)
    }
    assert.ok(text.includes('[REDACTED]'), text)
  } finally {
    env.setEnv('FAKE_FORGE_MODE', 'ok')
  }

  // Timeout kills the CLI and returns an explicit error.
  env.setEnv('FAKE_FORGE_MODE', 'timeout')
  env.setEnv('STUDIO_FORGE_TIMEOUT_MS', '450')
  try {
    const started = Date.now()
    const timedOut = await env.forge(
      'POST',
      '/pr/create',
      { projectId: github.id, title: 'feat: timeout', body: 'body', confirm: true },
      { key: 'pr-gh-timeout' },
    )
    const elapsed = Date.now() - started
    assert.equal(timedOut.statusCode, 504, timedOut.body)
    assert.equal(timedOut.json().error.code, 'RETRY_LATER')
    assert.equal(timedOut.json().error.details.reason, 'timeout')
    assert.ok(elapsed < 8000, `timeout took too long: ${elapsed}ms`)
  } finally {
    env.setEnv('FAKE_FORGE_MODE', 'ok')
    env.setEnv('STUDIO_FORGE_TIMEOUT_MS', undefined)
  }

  // Failed attempts are not cached: the same key succeeds when the CLI recovers.
  const recovered = await env.forge(
    'POST',
    '/pr/create',
    { projectId: github.id, title: 'feat: timeout', body: 'body', confirm: true },
    { key: 'pr-gh-timeout' },
  )
  assert.equal(recovered.statusCode, 201, recovered.body)
  assert.equal(recovered.json().data.url, 'https://github.com/Acme/Orders/pull/123')
})

test('forge GitLab MR create uses glab with --description-file stdin and --push=false', async (context) => {
  const env = await setup(context)
  const glRepo = makeRepo(env.root, 'gitlab-pr', 'https://oauth2:glpat-remoteSecret123456@gitlab.com/group/sub/proj.git', 'feature/gl')
  const gitlab = await env.registerProject('GLPR', glRepo)
  env.clearLog()

  const payload = {
    projectId: gitlab.id,
    title: 'feat: gitlab merge request',
    body: 'GitLab body line 1\nGitLab body line 2 with $(echo nope)',
    base: 'main',
    head: 'feature/gl',
    draft: false,
    confirm: true,
  }
  const created = await env.forge('POST', '/pr/create', payload, { key: 'pr-gl-create-1' })
  assert.equal(created.statusCode, 201, created.body)
  const result = created.json().data
  assert.equal(result.created, true)
  assert.equal(result.provider, 'gitlab')
  assert.equal(result.cli, 'glab')
  assert.equal(result.url, 'https://gitlab.com/group/sub/proj/-/merge_requests/9')
  assert.equal(result.repository, 'gitlab.com/group/sub/proj')
  assert.equal(result.base, 'main')
  assert.equal(result.head, 'feature/gl')

  const log = env.readLog()
  assert.equal(log.length, 1)
  assert.deepEqual(log[0]!.args, [
    'mr',
    'create',
    '--repo',
    'https://gitlab.com/group/sub/proj',
    '--title',
    payload.title,
    '--description-file',
    '-',
    '--source-branch',
    'feature/gl',
    '--target-branch',
    'main',
    '--yes',
    '--no-editor',
    '--push=false',
  ])
  assert.ok(log[0]!.args.includes('--push=false'), 'glab must be told not to push')
  assert.ok(!log[0]!.args.includes('--fill'), 'glab must not use --fill (it pushes by default)')
  assert.equal(log[0]!.stdin, payload.body)
  assert.equal(log[0]!.envLeak, false)
  for (const arg of log[0]!.args) {
    assert.ok(!arg.includes('GitLab body'), `body must not be in argv: ${arg}`)
  }

  const replay = await env.forge('POST', '/pr/create', payload, { key: 'pr-gl-create-1' })
  assert.equal(replay.statusCode, 201, replay.body)
  assert.equal(replay.json().data.url, result.url)
  assert.equal(env.readLog().length, 1, 'idempotent replay must not call glab again')

  // GitLab auth failure is explicit.
  env.setEnv('FAKE_FORGE_MODE', 'auth')
  try {
    const auth = await env.forge(
      'POST',
      '/pr/create',
      { ...payload, title: 'feat: gitlab auth' },
      { key: 'pr-gl-auth' },
    )
    assert.equal(auth.statusCode, 409, auth.body)
    assert.equal(auth.json().error.details.reason, 'auth_required')
    assert.ok(auth.json().error.message.includes('glab auth login'), auth.json().error.message)
  } finally {
    env.setEnv('FAKE_FORGE_MODE', 'ok')
  }
})

// ---------------------------------------------------------------------------
// Read-only checks
// ---------------------------------------------------------------------------

test('forge checks reports real pass/fail/pending/unavailable states without faking success', async (context) => {
  const env = await setup(context)
  const github = await env.registerProject('GHCHK', makeRepo(env.root, 'github-checks', 'https://github.com/Acme/Orders.git'))
  const gitlab = await env.registerProject('GLCHK', makeRepo(env.root, 'gitlab-checks', 'https://gitlab.com/group/sub/proj.git'))
  const gitea = await env.registerProject('GTCHK', makeRepo(env.root, 'gitea-checks', 'https://gitea.example.com/acme/orders.git'))
  const local = await env.registerProject('LOCCHK', makeRepo(env.root, 'local-checks', null))
  env.clearLog()

  // GitHub project-backed checks: pass.
  const ghPass = await env.forge('POST', '/checks', { projectId: github.id })
  assert.equal(ghPass.statusCode, 200, ghPass.body)
  const ghPassData = ghPass.json().data
  assert.equal(ghPassData.provider, 'github')
  assert.equal(ghPassData.cli, 'gh')
  assert.equal(ghPassData.available, true)
  assert.equal(ghPassData.state, 'pass')
  assert.equal(ghPassData.reason, 'ok')
  assert.equal(ghPassData.error, null)
  assert.deepEqual(ghPassData.summary, { total: 2, passed: 1, failed: 0, pending: 0, skipped: 1 })
  assert.equal(ghPassData.checks[0].name, 'lint')
  assert.equal(ghPassData.checks[0].state, 'pass')
  assert.equal(ghPassData.checks[0].link, 'https://github.com/Acme/Orders/actions/runs/1')
  assert.equal(ghPassData.target.branch, 'main')
  assert.equal(ghPassData.target.repository, 'github.com/Acme/Orders')
  assert.deepEqual(env.readLog()[0]!.args.slice(0, 6), [
    'pr',
    'checks',
    'main',
    '--repo',
    'github.com/Acme/Orders',
    '--json',
  ])

  // GitHub checks: fail + sanitized description; exit code 1 with valid JSON.
  env.setEnv('FAKE_FORGE_MODE', 'checks-fail')
  try {
    const ghFail = await env.forge('POST', '/checks', { projectId: github.id })
    assert.equal(ghFail.statusCode, 200, ghFail.body)
    const data = ghFail.json().data
    assert.equal(data.available, true)
    assert.equal(data.state, 'fail')
    assert.equal(data.error, null)
    assert.deepEqual(data.summary, { total: 2, passed: 1, failed: 1, pending: 0, skipped: 0 })
    assert.equal(data.checks[1].name, 'unit')
    assert.equal(data.checks[1].state, 'fail')
    assert.ok(!data.checks[1].description.includes('ghp_checkSecret'), data.checks[1].description)
    assert.ok(data.checks[1].description.includes('[REDACTED]'), data.checks[1].description)
  } finally {
    env.setEnv('FAKE_FORGE_MODE', 'ok')
  }

  // GitHub checks: pending (gh exits 8 while still printing valid JSON).
  env.setEnv('FAKE_FORGE_MODE', 'checks-pending')
  try {
    const ghPending = await env.forge('POST', '/checks', { projectId: github.id })
    const data = ghPending.json().data
    assert.equal(ghPending.statusCode, 200, ghPending.body)
    assert.equal(data.available, true)
    assert.equal(data.state, 'pending')
    assert.equal(data.error, null)
    assert.deepEqual(data.summary, { total: 1, passed: 0, failed: 0, pending: 1, skipped: 0 })
  } finally {
    env.setEnv('FAKE_FORGE_MODE', 'ok')
  }

  // URL-backed checks for GitHub PR.
  const ghUrlCheck = await env.forge('POST', '/checks', {
    url: 'https://github.com/Acme/Orders/pull/123?utm=1',
  })
  assert.equal(ghUrlCheck.statusCode, 200, ghUrlCheck.body)
  assert.equal(ghUrlCheck.json().data.available, true)
  assert.equal(ghUrlCheck.json().data.state, 'pass')
  assert.equal(ghUrlCheck.json().data.target.url, 'https://github.com/Acme/Orders/pull/123')
  assert.equal(ghUrlCheck.json().data.target.repository, 'Acme/Orders')
  assert.deepEqual(env.readLog().at(-1)!.args.slice(0, 3), [
    'pr',
    'checks',
    'https://github.com/Acme/Orders/pull/123',
  ])

  // No PR / pipeline -> available:false with real CLI error, never a fake pass.
  env.setEnv('FAKE_FORGE_MODE', 'nopr')
  try {
    const noPr = await env.forge('POST', '/checks', { projectId: github.id })
    assert.equal(noPr.statusCode, 200, noPr.body)
    const data = noPr.json().data
    assert.equal(data.available, false)
    assert.equal(data.state, 'unknown')
    assert.equal(data.reason, 'no_pr')
    assert.ok(String(data.error).includes('no pull requests found'), data.error)
    assert.deepEqual(data.checks, [])
    assert.deepEqual(data.summary, { total: 0, passed: 0, failed: 0, pending: 0, skipped: 0 })
  } finally {
    env.setEnv('FAKE_FORGE_MODE', 'ok')
  }

  // Bad output -> explicit bad_output error.
  env.setEnv('FAKE_FORGE_MODE', 'badjson')
  try {
    const bad = await env.forge('POST', '/checks', { projectId: github.id })
    assert.equal(bad.statusCode, 200, bad.body)
    assert.equal(bad.json().data.available, false)
    assert.equal(bad.json().data.reason, 'bad_output')
    assert.ok(String(bad.json().data.error).includes('无法解析'), bad.json().data.error)
  } finally {
    env.setEnv('FAKE_FORGE_MODE', 'ok')
  }

  // Missing CLI -> explicit unavailable error.
  env.setEnv('STUDIO_GH_BIN', path.join(env.root, 'missing-gh-binary'))
  try {
    const missing = await env.forge('POST', '/checks', { projectId: github.id })
    assert.equal(missing.statusCode, 200, missing.body)
    assert.equal(missing.json().data.available, false)
    assert.equal(missing.json().data.reason, 'cli_missing')
    assert.ok(String(missing.json().data.error).includes('未找到 gh CLI'), missing.json().data.error)
  } finally {
    env.setEnv('STUDIO_GH_BIN', env.ghBin)
  }

  // Auth failure -> explicit unavailable error.
  env.setEnv('FAKE_FORGE_MODE', 'auth')
  try {
    const auth = await env.forge('POST', '/checks', { projectId: github.id })
    assert.equal(auth.statusCode, 200, auth.body)
    assert.equal(auth.json().data.available, false)
    assert.equal(auth.json().data.reason, 'auth_required')
    assert.ok(String(auth.json().data.error).includes('gh auth login'), auth.json().data.error)
  } finally {
    env.setEnv('FAKE_FORGE_MODE', 'ok')
  }

  // Timeout -> explicit unavailable error.
  env.setEnv('FAKE_FORGE_MODE', 'timeout')
  env.setEnv('STUDIO_FORGE_TIMEOUT_MS', '450')
  try {
    const started = Date.now()
    const timedOut = await env.forge('POST', '/checks', { projectId: github.id })
    const elapsed = Date.now() - started
    assert.equal(timedOut.statusCode, 200, timedOut.body)
    assert.equal(timedOut.json().data.available, false)
    assert.equal(timedOut.json().data.reason, 'timeout')
    assert.ok(String(timedOut.json().data.error).includes('超时'), timedOut.json().data.error)
    assert.ok(elapsed < 8000, `timeout took too long: ${elapsed}ms`)
  } finally {
    env.setEnv('FAKE_FORGE_MODE', 'ok')
    env.setEnv('STUDIO_FORGE_TIMEOUT_MS', undefined)
  }

  // GitLab project-backed checks: pass/fail/pending.
  env.clearLog()
  const glPass = await env.forge('POST', '/checks', { projectId: gitlab.id })
  assert.equal(glPass.statusCode, 200, glPass.body)
  const glPassData = glPass.json().data
  assert.equal(glPassData.provider, 'gitlab')
  assert.equal(glPassData.cli, 'glab')
  assert.equal(glPassData.available, true)
  assert.equal(glPassData.state, 'pass')
  assert.equal(glPassData.summary.total, 2)
  assert.equal(glPassData.summary.passed, 1)
  assert.equal(glPassData.summary.skipped, 1)
  assert.equal(glPassData.target.branch, 'main')
  assert.equal(glPassData.target.repository, 'gitlab.com/group/sub/proj')
  assert.deepEqual(env.readLog()[0]!.args, [
    'ci',
    'status',
    '--output',
    'json',
    '--branch',
    'main',
    '--repo',
    'https://gitlab.com/group/sub/proj',
  ])

  env.setEnv('FAKE_FORGE_MODE', 'checks-fail')
  try {
    const glFail = await env.forge('POST', '/checks', { projectId: gitlab.id })
    assert.equal(glFail.json().data.available, true)
    assert.equal(glFail.json().data.state, 'fail')
    assert.equal(glFail.json().data.summary.failed, 1)
    assert.equal(glFail.json().data.checks[1].name, 'build')
    assert.equal(glFail.json().data.checks[1].state, 'fail')
  } finally {
    env.setEnv('FAKE_FORGE_MODE', 'ok')
  }

  env.setEnv('FAKE_FORGE_MODE', 'checks-pending')
  try {
    const glPending = await env.forge('POST', '/checks', { projectId: gitlab.id })
    assert.equal(glPending.json().data.available, true)
    assert.equal(glPending.json().data.state, 'pending')
    assert.equal(glPending.json().data.checks[0].state, 'pending')
  } finally {
    env.setEnv('FAKE_FORGE_MODE', 'ok')
  }

  env.setEnv('FAKE_FORGE_MODE', 'nopr')
  try {
    const glNoPr = await env.forge('POST', '/checks', { projectId: gitlab.id })
    assert.equal(glNoPr.statusCode, 200, glNoPr.body)
    assert.equal(glNoPr.json().data.available, false)
    assert.equal(glNoPr.json().data.reason, 'no_pr')
    assert.ok(String(glNoPr.json().data.error).includes('no pipeline found'), glNoPr.json().data.error)
  } finally {
    env.setEnv('FAKE_FORGE_MODE', 'ok')
  }

  // GitLab MR URL resolves source branch via real glab mr view, then glab ci status.
  env.clearLog()
  const glUrl = await env.forge('POST', '/checks', {
    url: 'https://gitlab.com/group/sub/proj/-/merge_requests/9',
  })
  assert.equal(glUrl.statusCode, 200, glUrl.body)
  const glUrlData = glUrl.json().data
  assert.equal(glUrlData.available, true)
  assert.equal(glUrlData.state, 'pass')
  assert.equal(glUrlData.target.branch, 'feature/gl')
  assert.equal(glUrlData.target.url, 'https://gitlab.com/group/sub/proj/-/merge_requests/9')
  const glUrlLog = env.readLog()
  assert.equal(glUrlLog.length, 2)
  assert.deepEqual(glUrlLog[0]!.args, [
    'mr',
    'view',
    'https://gitlab.com/group/sub/proj/-/merge_requests/9',
    '--output',
    'json',
  ])
  assert.deepEqual(glUrlLog[1]!.args, [
    'ci',
    'status',
    '--output',
    'json',
    '--branch',
    'feature/gl',
    '--repo',
    'https://gitlab.com/group/sub/proj',
  ])

  // Unsupported / missing remotes.
  const noRemote = await env.forge('POST', '/checks', { projectId: local.id })
  assert.equal(noRemote.statusCode, 200, noRemote.body)
  assert.equal(noRemote.json().data.available, false)
  assert.equal(noRemote.json().data.reason, 'no_remote')

  const unsupported = await env.forge('POST', '/checks', { projectId: gitea.id })
  assert.equal(unsupported.statusCode, 200, unsupported.body)
  assert.equal(unsupported.json().data.available, false)
  assert.equal(unsupported.json().data.reason, 'unsupported_provider')

  // Validation errors.
  const empty = await env.forge('POST', '/checks', {})
  assert.equal(empty.statusCode, 400, empty.body)
  assert.equal(empty.json().error.code, 'VALIDATION_ERROR')
  for (const url of [
    'https://github.com/Acme/Orders/issues/42',
    'javascript:alert(1)',
    'https://user:pass@github.com/Acme/Orders/pull/1',
  ]) {
    const bad = await env.forge('POST', '/checks', { url })
    assert.equal(bad.statusCode, 400, `${url}: ${bad.body}`)
  }
  const missing = await env.forge('POST', '/checks', { projectId: 'missing-project' })
  assert.equal(missing.statusCode, 404, missing.body)
})
