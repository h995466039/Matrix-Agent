import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'
import Fastify from 'fastify'
import test from 'node:test'
import type { TestContext } from 'node:test'
import { RelayDatabase } from '../src/db.js'
import { ApiError, sendError } from '../src/errors.js'
import { registerStudioSshRoutes } from '../src/studio/ssh-routes.js'
import {
  buildRemoteWorkspaceScript,
  buildSshEnv,
  buildSshExecArgs,
  buildSshForwardArgs,
  buildSshShellArgs,
  buildSshTestArgs,
  fingerprintKeyBlob,
  sanitizeSshText,
  shellQuote,
  sshTarget,
  type SshHostRow,
} from '../src/studio/ssh-runtime.js'
import { createTempGitRepo, makeTempDir } from './helper.js'

const FAKE_SSH_SOURCE = `
import fs from 'node:fs'
import path from 'node:path'
import crypto from 'node:crypto'
import { spawnSync } from 'node:child_process'

const argv = process.argv.slice(2)
const logPath = process.env.FAKE_SSH_LOG
function appendLog(record) {
  if (logPath) fs.appendFileSync(logPath, JSON.stringify(record) + '\\n', 'utf8')
}
let mode = process.env.FAKE_SSH_MODE || 'ok'
const modeFile = process.env.FAKE_SSH_MODE_FILE
if (modeFile) {
  try {
    const text = fs.readFileSync(modeFile, 'utf8').trim()
    if (text) mode = text
  } catch {}
}
const dd = argv.indexOf('--')
const afterDest = dd >= 0 ? argv.slice(dd + 2) : []
const remoteCommand = afterDest.join(' ')
const opMatch = /^STUDIO_SSH_OP=([a-z-]+);/.exec(remoteCommand)

function fail(message, code) {
  const error = new Error(message)
  error.exitCode = code || 1
  throw error
}
function b64d(line) {
  return Buffer.from(line || '', 'base64').toString('utf8')
}
function isInside(parent, child) {
  const rel = path.relative(parent, child)
  return rel === '' || (!rel.startsWith('..' + path.sep) && rel !== '..' && !path.isAbsolute(rel))
}
function mapRemote(remotePath) {
  const base = path.resolve(process.env.FAKE_SSH_REMOTE_ROOT || '')
  let p = remotePath
  if (p === '~') p = '/home/tester'
  else if (p.startsWith('~/')) p = '/home/tester/' + p.slice(2)
  if (!p.startsWith('/')) fail('root must be absolute', 41)
  const mapped = path.resolve(base, '.' + p)
  const rel = path.relative(base, mapped)
  if (rel.startsWith('..') || path.isAbsolute(rel)) fail('root escapes controlled area', 43)
  return mapped
}
function canonicalDir(local) {
  let real
  try { real = fs.realpathSync.native(local) } catch { fail('root directory not found', 44) }
  let st
  try { st = fs.statSync(real) } catch { fail('root directory not found', 44) }
  if (!st.isDirectory()) fail('root directory not found', 44)
  return real
}
function existingDir(rootRaw, rel) {
  const root = canonicalDir(mapRemote(rootRaw))
  if (!rel) return { root: root, dir: root }
  const target = path.resolve(root, ...rel.split('/'))
  let real
  try { real = fs.realpathSync.native(target) } catch { fail('directory not found', 44) }
  if (!isInside(root, real)) fail('path escapes controlled root', 43)
  let st
  try { st = fs.statSync(real) } catch { fail('directory not found', 44) }
  if (!st.isDirectory()) fail('directory not found', 44)
  return { root: root, dir: real }
}
function fileParent(rootRaw, rel) {
  const root = canonicalDir(mapRemote(rootRaw))
  const parts = rel.split('/')
  const name = parts.pop()
  if (!name || name === '.' || name === '..') fail('invalid file name', 41)
  const parentRaw = parts.length > 0 ? path.resolve(root, ...parts) : root
  let parent
  try { parent = fs.realpathSync.native(parentRaw) } catch { fail('parent directory not found', 44) }
  if (!isInside(root, parent)) fail('path escapes controlled root', 43)
  let st
  try { st = fs.statSync(parent) } catch { fail('parent not accessible', 44) }
  if (!st.isDirectory()) fail('parent not accessible', 44)
  return { root: root, parent: parent, target: path.join(parent, name) }
}
function lstatMaybe(p) {
  try { return fs.lstatSync(p) } catch { return null }
}
function resolvePotential(want) {
  let current = want
  const suffix = []
  while (lstatMaybe(current) === null) {
    const parent = path.dirname(current)
    if (parent === current) fail('cannot resolve path', 44)
    suffix.unshift(path.basename(current))
    current = parent
  }
  let real
  try { real = fs.realpathSync.native(current) } catch { fail('parent not accessible', 44) }
  let st
  try { st = fs.statSync(real) } catch { fail('parent not accessible', 44) }
  if (!st.isDirectory()) fail('parent not accessible', 44)
  return path.resolve(real, ...suffix)
}
function shaBuf(buf) {
  return crypto.createHash('sha256').update(buf).digest('hex')
}
function runGit(args) {
  const result = spawnSync('git', args, { encoding: 'utf8' })
  if (result.error) {
    process.stderr.write('unable to run git: ' + result.error.message + '\\n')
    process.exit(127)
  }
  if (result.stdout) process.stdout.write(result.stdout)
  if (result.stderr) process.stderr.write(result.stderr)
  process.exit(typeof result.status === 'number' ? result.status : 1)
}
function handleWorkspace(op, lines) {
  if (mode === 'fail-workspace-key') {
    process.stderr.write('Host key verification failed.\\n-----BEGIN OPENSSH PRIVATE KEY-----\\nWSECRETKEYBASE64\\n-----END OPENSSH PRIVATE KEY-----\\n')
    process.exit(128)
  }
  if (mode === 'slow-workspace') {
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 5000)
    process.exit(0)
  }
  if (op === 'fs-list') {
    const rootRaw = b64d(lines[0])
    const rel = b64d(lines[1])
    const limit = Number(lines[2])
    const resolved = existingDir(rootRaw, rel)
    const names = fs.readdirSync(resolved.dir)
    let shown = 0
    let more = 0
    let output = ''
    for (const name of names) {
      if (shown >= limit) { more = 1; break }
      const st = fs.lstatSync(path.join(resolved.dir, name))
      let type = 'O'
      let size = 0
      if (st.isSymbolicLink()) type = 'L'
      else if (st.isDirectory()) type = 'D'
      else if (st.isFile()) { type = 'F'; size = st.size }
      output += type + '\\t' + size + '\\t' + Buffer.from(name, 'utf8').toString('base64') + '\\n'
      shown += 1
    }
    output += 'OK\\t' + shown + '\\t' + more + '\\n'
    process.stdout.write(output)
    return
  }
  if (op === 'fs-read') {
    const rootRaw = b64d(lines[0])
    const rel = b64d(lines[1])
    const limit = Number(lines[2])
    const resolved = fileParent(rootRaw, rel)
    const st = lstatMaybe(resolved.target)
    if (st && st.isSymbolicLink()) fail('symbolic links are not allowed', 43)
    if (!st || !st.isFile()) fail('file not found', 44)
    if (st.size > limit) fail('file exceeds size limit', 47)
    const buf = fs.readFileSync(resolved.target)
    process.stdout.write('OK\\t' + shaBuf(buf) + '\\t' + buf.length + '\\n' + buf.toString('base64') + '\\n')
    return
  }
  if (op === 'fs-write') {
    const rootRaw = b64d(lines[0])
    const rel = b64d(lines[1])
    const expected = lines[2] || ''
    const limit = Number(lines[3])
    const chunks = lines.slice(4).map((line) => Buffer.from(line || '', 'base64'))
    const content = Buffer.concat(chunks)
    const resolved = fileParent(rootRaw, rel)
    const st = lstatMaybe(resolved.target)
    if (st && st.isSymbolicLink()) fail('symbolic links are not allowed', 43)
    if (st && st.isDirectory()) fail('target is a directory', 44)
    if (expected === 'absent') {
      if (st) fail('WRITE_CONFLICT target already exists', 42)
    } else if (expected !== 'any') {
      if (!/^[0-9a-f]{64}$/.test(expected)) fail('invalid expected sha', 41)
      if (!st || !st.isFile()) fail('WRITE_CONFLICT file missing', 42)
      if (shaBuf(fs.readFileSync(resolved.target)) !== expected) fail('WRITE_CONFLICT sha mismatch', 42)
    }
    if (content.length > limit) fail('content exceeds size limit', 47)
    const tmp = path.join(resolved.parent, '.studio-tmp-' + process.pid + '-' + Math.random().toString(36).slice(2))
    fs.writeFileSync(tmp, content)
    if (mode === 'fail-write-temp') {
      try { fs.unlinkSync(tmp) } catch {}
      fail('atomic replace failed', 45)
    }
    try {
      fs.renameSync(tmp, resolved.target)
    } catch (error) {
      try { fs.unlinkSync(tmp) } catch {}
      fail('atomic replace failed', 45)
    }
    process.stdout.write('OK\\t' + shaBuf(content) + '\\t' + content.length + '\\n')
    return
  }
  if (op === 'git-status') {
    const resolved = existingDir(b64d(lines[0]), b64d(lines[1]))
    runGit(['-C', resolved.dir, 'status', '--porcelain=v1', '--branch', '--untracked-files=normal'])
  }
  if (op === 'git-branches') {
    const resolved = existingDir(b64d(lines[0]), b64d(lines[1]))
    runGit(['-C', resolved.dir, 'branch', '--no-color', '--list'])
  }
  if (op === 'git-worktree-list') {
    const resolved = existingDir(b64d(lines[0]), b64d(lines[1]))
    runGit(['-C', resolved.dir, 'worktree', 'list', '--porcelain'])
  }
  if (op === 'git-worktree-add') {
    const root = canonicalDir(mapRemote(b64d(lines[0])))
    const rel = b64d(lines[1])
    const workMode = lines[2]
    const branch = b64d(lines[3])
    const start = b64d(lines[4])
    const want = path.resolve(root, ...rel.split('/'))
    if (!isInside(root, want) || want === root) fail('worktree path escapes controlled root', 43)
    if (lstatMaybe(want) !== null) fail('worktree path already exists', 46)
    const potential = resolvePotential(want)
    if (!isInside(root, potential)) fail('worktree path escapes controlled root', 43)
    if (potential !== want) fail('worktree path must not traverse symlinks', 43)
    if (workMode === 'existing') {
      if (!branch || branch.startsWith('-')) fail('invalid branch', 41)
      runGit(['-C', root, 'worktree', 'add', want, branch])
    }
    if (workMode === 'new') {
      if (!branch || branch.startsWith('-')) fail('invalid branch', 41)
      runGit(['-C', root, 'worktree', 'add', '-b', branch, want].concat(start ? [start] : []))
    }
    if (workMode === 'detached') {
      runGit(['-C', root, 'worktree', 'add', '--detach', want].concat(start ? [start] : []))
    }
    fail('invalid worktree mode', 41)
  }
  if (op === 'git-worktree-remove') {
    const root = canonicalDir(mapRemote(b64d(lines[0])))
    const rel = b64d(lines[1])
    const want = path.resolve(root, ...rel.split('/'))
    if (!isInside(root, want) || want === root) fail('cannot remove root worktree', 41)
    const st = lstatMaybe(want)
    if (!st) fail('worktree directory not found', 44)
    if (st.isSymbolicLink()) fail('worktree path must not be a symlink', 43)
    if (!st.isDirectory()) fail('worktree directory not found', 44)
    const potential = resolvePotential(want)
    if (!isInside(root, potential)) fail('worktree path escapes controlled root', 43)
    if (potential !== want) fail('worktree path must not traverse symlinks', 43)
    runGit(['-C', root, 'worktree', 'remove', want])
  }
  fail('unknown workspace op', 41)
}

if (opMatch) {
  let stdinText = ''
  process.stdin.setEncoding('utf8')
  process.stdin.on('data', (chunk) => { stdinText += chunk })
  process.stdin.on('end', () => {
    appendLog({ argv: argv, env: Object.assign({}, process.env), stdin: stdinText })
    try {
      const lines = stdinText.split('\\n')
      if (lines.length > 0 && lines[lines.length - 1] === '') lines.pop()
      handleWorkspace(opMatch[1], lines)
      process.exit(0)
    } catch (error) {
      process.stderr.write(String((error && error.message) || error) + '\\n')
      process.exit((error && error.exitCode) || 1)
    }
  })
  process.stdin.resume()
} else {
  appendLog({ argv: argv, env: Object.assign({}, process.env) })
  if (argv.includes('-N')) {
    if (mode === 'fail-forward') {
      process.stderr.write('channel_setup_fwd_listener_tcpip: cannot listen to port\\n')
      process.exit(255)
    }
    setInterval(() => {}, 1000)
  } else if (remoteCommand) {
    if (mode === 'fail-hostkey') {
      process.stderr.write('Host key verification failed.\\n-----BEGIN OPENSSH PRIVATE KEY-----\\nSECRETKEYBASE64\\n-----END OPENSSH PRIVATE KEY-----\\n')
      process.exit(255)
    }
    if (mode === 'fail-auth') {
      process.stderr.write('Permission denied (publickey).\\n')
      process.exit(255)
    }
    if (mode === 'slow') {
      setTimeout(() => process.exit(0), 5000)
    } else if (mode === 'exit7') {
      process.stderr.write('remote error\\n')
      process.exit(7)
    } else if (remoteCommand.startsWith('echo ')) {
      process.stdout.write(remoteCommand.slice(5) + '\\n')
      process.exit(0)
    } else {
      process.stdout.write('remote-output:' + remoteCommand + '\\n')
      process.exit(0)
    }
  } else {
    process.stdout.write('fake-ssh ready\\n')
    process.stdin.setEncoding('utf8')
    process.stdin.on('data', (chunk) => {
      process.stdout.write('echo:' + chunk)
      if (chunk.includes('exit')) process.exit(0)
    })
    process.stdin.on('end', () => process.exit(0))
    process.stdin.resume()
  }
}
`

type TestApp = ReturnType<typeof Fastify>

interface FakeRecord {
  argv: string[]
  env: Record<string, string>
  stdin?: string
}

function key(prefix = 'k'): string {
  return `${prefix}-${Math.random().toString(36).slice(2)}-${Date.now().toString(36)}`
}

function fakeSshWrapper(root: string): string {
  const script = path.join(root, 'fake-ssh.mjs')
  fs.writeFileSync(script, FAKE_SSH_SOURCE, 'utf8')
  if (process.platform === 'win32') {
    const cmd = path.join(root, 'fake-ssh.cmd')
    fs.writeFileSync(cmd, `@echo off\r\n"${process.execPath}" "${script}" %*\r\n`, 'utf8')
    return cmd
  }
  const sh = path.join(root, 'fake-ssh')
  fs.writeFileSync(sh, `#!/bin/sh\nexec "${process.execPath}" "${script}" "$@"\n`, 'utf8')
  fs.chmodSync(sh, 0o755)
  return sh
}

async function setup(
  context: TestContext,
  opts: {
    mode?: string
    testTimeoutMs?: number
    execTimeoutMs?: number
    maxFileBytes?: number
    maxListEntries?: number
  } = {},
) {
  const root = makeTempDir('relay-studio-ssh-')
  const remoteRoot = path.join(root, 'remote')
  fs.mkdirSync(remoteRoot)
  const db = new RelayDatabase(':memory:')
  const logPath = path.join(root, 'ssh-log.jsonl')
  const modeFile = path.join(root, 'ssh-mode.txt')
  fs.writeFileSync(modeFile, opts.mode ?? 'ok', 'utf8')
  const keyDir = path.join(root, 'keys')
  fs.mkdirSync(keyDir)
  const keyFile = path.join(keyDir, 'id_test')
  const keyMaterial = '-----BEGIN OPENSSH PRIVATE KEY-----\nSUPER_SECRET_KEY_MATERIAL\n-----END OPENSSH PRIVATE KEY-----\n'
  fs.writeFileSync(keyFile, keyMaterial, 'utf8')
  const outsideKey = path.join(root, 'outside_key')
  fs.writeFileSync(outsideKey, keyMaterial, 'utf8')
  const knownHosts = path.join(root, 'known_hosts')
  const fakeSsh = fakeSshWrapper(root)
  const app: TestApp = Fastify({ logger: false })
  app.setErrorHandler((error, _request, reply) => {
    if (error instanceof ApiError) return sendError(reply, error)
    const fastifyError = error as { statusCode?: number; message?: string }
    return reply.code(fastifyError.statusCode ?? 500).type('application/json; charset=utf-8').send({
      ok: false,
      error: { code: 'INTERNAL_ERROR', message: fastifyError.message ?? 'error' },
    })
  })
  const runtime = registerStudioSshRoutes(app, { db }, '/api/v1', {
    sshBinary: fakeSsh,
    knownHostsFile: knownHosts,
    allowedKeyDirs: [keyDir],
    env: {
      FAKE_SSH_LOG: logPath,
      FAKE_SSH_MODE_FILE: modeFile,
      FAKE_SSH_REMOTE_ROOT: remoteRoot,
    },
    testTimeoutMs: opts.testTimeoutMs ?? 2000,
    execTimeoutMs: opts.execTimeoutMs ?? 2000,
    forwardStartupMs: 120,
    ...(opts.maxFileBytes !== undefined ? { maxFileBytes: opts.maxFileBytes } : {}),
    ...(opts.maxListEntries !== undefined ? { maxListEntries: opts.maxListEntries } : {}),
  })
  await app.ready()
  context.after(async () => {
    await app.close()
    try {
      db.raw.close()
    } catch {
      // ignore
    }
  })
  return {
    root,
    remoteRoot,
    db,
    app,
    runtime,
    logPath,
    modeFile,
    keyDir,
    keyFile,
    keyMaterial,
    outsideKey,
    knownHosts,
    setMode(mode: string) {
      fs.writeFileSync(modeFile, mode, 'utf8')
    },
    records(): FakeRecord[] {
      if (!fs.existsSync(logPath)) return []
      return fs
        .readFileSync(logPath, 'utf8')
        .split(/\r?\n/)
        .filter((line) => line.trim().length > 0)
        .map((line) => JSON.parse(line) as FakeRecord)
    },
  }
}

async function write(
  app: TestApp,
  method: 'POST' | 'PATCH' | 'DELETE',
  url: string,
  payload?: unknown,
  idempotencyKey: string = key('idem'),
) {
  return app.inject({
    method,
    url,
    headers: { 'idempotency-key': idempotencyKey },
    payload: payload === undefined ? undefined : (payload as object),
  })
}

async function read(app: TestApp, url: string) {
  return app.inject({ method: 'GET', url })
}

function knownHostsLine(address: string, port: number, material: string): { line: string; fingerprint: string } {
  const blob = Buffer.from(material, 'utf8')
  const host = port === 22 ? address : `[${address}]:${port}`
  return {
    line: `${host} ssh-ed25519 ${blob.toString('base64')}\n`,
    fingerprint: fingerprintKeyBlob(blob),
  }
}

async function waitForOutput(
  app: TestApp,
  sessionId: string,
  cursor: number,
  needle: string,
  timeoutMs = 3000,
): Promise<{ output: string; next: number }> {
  const deadline = Date.now() + timeoutMs
  let output = ''
  let next = cursor
  while (Date.now() < deadline) {
    const response = await read(app, `/api/v1/studio/ssh-sessions/${sessionId}?after=${next}`)
    assert.equal(response.statusCode, 200, response.body)
    const data = response.json().data as { output: string; next: number }
    output += data.output
    next = data.next
    if (output.includes(needle)) return { output, next }
    await new Promise((resolve) => setTimeout(resolve, 30))
  }
  throw new Error(`Timed out waiting for output ${needle}; got ${output}`)
}

function hasOpt(argv: string[], keyValue: string): boolean {
  for (let index = 0; index < argv.length - 1; index += 1) {
    if (argv[index] === '-o' && argv[index + 1] === keyValue) return true
  }
  return false
}

function hostForArgs(): SshHostRow {
  return {
    id: 'HOST-TEST',
    name: 'test',
    address: '10.0.0.10',
    port: 22,
    user: 'deploy',
    auth: 'agent',
    credential_ref: null,
    dir: '/srv/app',
    jump_json: null,
    version: 1,
    fingerprint: null,
    created_at: new Date().toISOString(),
    updated_at: new Date().toISOString(),
  }
}

test('SSH host CRUD validates target, dir, key path and rejects plaintext password storage', async (context) => {
  const env = await setup(context)
  const { app, db, keyDir, keyFile, outsideKey, keyMaterial, root } = env
  const base = '/api/v1/studio/ssh-hosts'

  const empty = await read(app, base)
  assert.equal(empty.statusCode, 200, empty.body)
  assert.deepEqual(empty.json().data.items, [])

  const invalidPayloads: Array<Record<string, unknown>> = [
    { name: 'a', address: '10.0.0.1 x', user: 'deploy', auth: 'agent' },
    { name: 'a', address: '-oProxyCommand=x', user: 'deploy', auth: 'agent' },
    { name: 'a', address: 'user@host', user: 'deploy', auth: 'agent' },
    { name: 'a', address: '10.0.0.1', port: 0, user: 'deploy', auth: 'agent' },
    { name: 'a', address: '10.0.0.1', port: 70000, user: 'deploy', auth: 'agent' },
    { name: 'a', address: '10.0.0.1', user: '-oProxyCommand=x', auth: 'agent' },
    { name: 'a', address: '10.0.0.1', user: 'bad user', auth: 'agent' },
    { name: 'a', address: '10.0.0.1', user: 'deploy', auth: 'agent', dir: 'relative/dir' },
    { name: 'a', address: '10.0.0.1', user: 'deploy', auth: 'agent', dir: '/srv/app\nrm -rf /' },
    { name: 'a', address: '10.0.0.1', user: 'deploy', auth: 'password' },
    { name: 'a', address: '10.0.0.1', user: 'deploy', auth: 'agent', password: 'plain-text-secret' },
    { name: 'a', address: '10.0.0.1', user: 'deploy', auth: 'key' },
    { name: 'a', address: '10.0.0.1', user: 'deploy', auth: 'key', credentialRef: 'relative/key' },
    { name: 'a', address: '10.0.0.1', user: 'deploy', auth: 'key', credentialRef: outsideKey },
    { name: 'a', address: '10.0.0.1', user: 'deploy', auth: 'key', credentialRef: keyDir },
    { name: 'a', address: '10.0.0.1', user: 'deploy', auth: 'key', credentialRef: path.join(keyDir, 'missing') },
    { name: 'a', address: '10.0.0.1', user: 'deploy', auth: 'key', credentialRef: path.join(keyDir, '..', '..', 'outside_key') },
  ]
  for (const payload of invalidPayloads) {
    const response = await write(app, 'POST', base, payload)
    assert.equal(response.statusCode, 400, `${JSON.stringify(payload)} => ${response.body}`)
    assert.equal(response.json().error.code, 'VALIDATION_ERROR')
    assert.ok(!response.body.includes('plain-text-secret'), 'password must not be echoed')
    assert.ok(!response.body.includes(keyMaterial), 'key material must not be echoed')
  }
  for (const tableRow of db.prepare('SELECT * FROM studio_ssh_hosts').all()) {
    assert.fail(`invalid payload was stored: ${JSON.stringify(tableRow)}`)
  }

  const agentCreated = await write(app, 'POST', base, {
    name: 'prod',
    address: '10.0.0.10',
    port: 22,
    user: 'deploy',
    auth: 'agent',
    dir: '/srv/app',
  })
  assert.equal(agentCreated.statusCode, 201, agentCreated.body)
  const agentHost = agentCreated.json().data
  assert.match(agentHost.hostId, /^HOST-/)
  assert.equal(agentHost.version, 1)
  assert.equal(agentHost.auth, 'agent')
  assert.equal(agentHost.credentialConfigured, false)
  assert.equal(agentHost.credentialRef, null)
  assert.equal(agentHost.dir, '/srv/app')
  assert.equal(agentHost.fingerprint, null)
  assert.equal(agentHost.supported, true)

  const keyCreated = await write(app, 'POST', base, {
    name: 'staging',
    address: '10.0.0.11',
    port: 2222,
    user: 'deploy',
    auth: 'key',
    credentialRef: keyFile,
    dir: '~/app',
  })
  assert.equal(keyCreated.statusCode, 201, keyCreated.body)
  assert.ok(!keyCreated.body.includes(keyFile), 'key path should not be returned to clients')
  assert.ok(!keyCreated.body.includes('SUPER_SECRET'), 'key material must never leak')
  const keyHost = keyCreated.json().data
  assert.equal(keyHost.credentialConfigured, true)
  assert.equal(keyHost.credentialRef, 'configured')
  const storedKey = db.prepare('SELECT credential_ref, auth FROM studio_ssh_hosts WHERE id = ?').get(keyHost.hostId) as {
    credential_ref: string
    auth: string
  }
  assert.equal(storedKey.credential_ref, keyFile)
  assert.equal(storedKey.auth, 'key')

  const duplicateName = await write(app, 'POST', base, {
    name: 'PROD',
    address: '10.0.0.99',
    user: 'other',
    auth: 'agent',
  })
  assert.equal(duplicateName.statusCode, 409, duplicateName.body)
  assert.equal(duplicateName.json().error.code, 'RESOURCE_IN_USE')

  const duplicateEndpoint = await write(app, 'POST', base, {
    name: 'prod-copy',
    address: '10.0.0.10',
    port: 22,
    user: 'deploy',
    auth: 'agent',
  })
  assert.equal(duplicateEndpoint.statusCode, 409, duplicateEndpoint.body)

  const list = await read(app, base)
  assert.equal(list.json().data.items.length, 2)
  const single = await read(app, `${base}/${keyHost.hostId}`)
  assert.equal(single.statusCode, 200, single.body)
  assert.equal(single.json().data.name, 'staging')

  const patched = await write(app, 'PATCH', `${base}/${agentHost.hostId}`, {
    expectedVersion: 1,
    name: 'prod-renamed',
    dir: '/srv/next',
  })
  assert.equal(patched.statusCode, 200, patched.body)
  assert.equal(patched.json().data.version, 2)
  assert.equal(patched.json().data.name, 'prod-renamed')
  assert.equal(patched.json().data.dir, '/srv/next')

  const stale = await write(app, 'PATCH', `${base}/${agentHost.hostId}`, {
    expectedVersion: 1,
    name: 'too-old',
  })
  assert.equal(stale.statusCode, 409, stale.body)
  assert.equal(stale.json().error.code, 'VERSION_CONFLICT')

  db.prepare('UPDATE studio_ssh_hosts SET fingerprint = ? WHERE id = ?').run('SHA256:pinned', agentHost.hostId)
  const moved = await write(app, 'PATCH', `${base}/${agentHost.hostId}`, {
    expectedVersion: 2,
    address: '10.0.0.12',
    port: 2200,
  })
  assert.equal(moved.statusCode, 200, moved.body)
  assert.equal(moved.json().data.version, 3)
  assert.equal(moved.json().data.fingerprint, null, 'changing endpoint must clear pinned fingerprint')

  const switchedToAgent = await write(app, 'PATCH', `${base}/${keyHost.hostId}`, {
    expectedVersion: 1,
    auth: 'agent',
  })
  assert.equal(switchedToAgent.statusCode, 200, switchedToAgent.body)
  assert.equal(switchedToAgent.json().data.credentialConfigured, false)
  const cleared = db.prepare('SELECT credential_ref FROM studio_ssh_hosts WHERE id = ?').get(keyHost.hostId) as {
    credential_ref: string | null
  }
  assert.equal(cleared.credential_ref, null)

  const staleDelete = await write(app, 'DELETE', `${base}/${agentHost.hostId}`, { expectedVersion: 2 })
  assert.equal(staleDelete.statusCode, 409, staleDelete.body)
  const deleted = await write(app, 'DELETE', `${base}/${agentHost.hostId}`, { expectedVersion: 3 })
  assert.equal(deleted.statusCode, 200, deleted.body)
  assert.equal(deleted.json().data.removed, true)
  const missing = await read(app, `${base}/${agentHost.hostId}`)
  assert.equal(missing.statusCode, 404, missing.body)
  assert.ok(fs.existsSync(root))
})

test('SSH connection test uses strict OpenSSH args, pins fingerprint and sanitizes failures', async (context) => {
  const env = await setup(context, { testTimeoutMs: 400 })
  const { app, db, records, knownHosts, setMode, keyFile, keyMaterial } = env
  const base = '/api/v1/studio/ssh-hosts'
  const devNull = process.platform === 'win32' ? 'NUL' : '/dev/null'

  const previousSecret = process.env.RELAY_TEST_SECRET
  process.env.RELAY_TEST_SECRET = 'relay-secret-should-not-leak'
  context.after(() => {
    if (previousSecret === undefined) delete process.env.RELAY_TEST_SECRET
    else process.env.RELAY_TEST_SECRET = previousSecret
  })

  const created = await write(app, 'POST', base, {
    name: 'prod',
    address: '10.0.0.10',
    port: 22,
    user: 'deploy',
    auth: 'agent',
  })
  assert.equal(created.statusCode, 201, created.body)
  const host = created.json().data

  const firstKey = knownHostsLine('10.0.0.10', 22, 'fake-host-key-one')
  fs.writeFileSync(knownHosts, firstKey.line, 'utf8')
  const beforeSpawn = records().length
  const tested = await write(app, 'POST', `${base}/${host.hostId}/test`, { expectedVersion: 1 })
  assert.equal(tested.statusCode, 200, tested.body)
  const result = tested.json().data
  assert.equal(result.state, 'ok', tested.body)
  assert.equal(result.fingerprint, firstKey.fingerprint)
  assert.equal(result.expectedFingerprint, null)
  assert.equal(result.observedFingerprint, firstKey.fingerprint)
  assert.equal(typeof result.latencyMs, 'number')
  const stored = db.prepare('SELECT fingerprint FROM studio_ssh_hosts WHERE id = ?').get(host.hostId) as {
    fingerprint: string | null
  }
  assert.equal(stored.fingerprint, firstKey.fingerprint)

  const afterTestRecords = records()
  assert.equal(afterTestRecords.length, beforeSpawn + 1)
  const record = afterTestRecords.at(-1)!
  const argv = record.argv
  assert.ok(hasOpt(argv, 'StrictHostKeyChecking=yes'), JSON.stringify(argv))
  assert.ok(hasOpt(argv, 'BatchMode=yes'), JSON.stringify(argv))
  assert.ok(hasOpt(argv, `UserKnownHostsFile=${knownHosts}`), JSON.stringify(argv))
  assert.ok(hasOpt(argv, `GlobalKnownHostsFile=${devNull}`), JSON.stringify(argv))
  assert.ok(hasOpt(argv, 'PasswordAuthentication=no'), JSON.stringify(argv))
  assert.ok(hasOpt(argv, 'KbdInteractiveAuthentication=no'), JSON.stringify(argv))
  assert.ok(hasOpt(argv, 'PreferredAuthentications=publickey'), JSON.stringify(argv))
  assert.ok(hasOpt(argv, 'NumberOfPasswordPrompts=0'), JSON.stringify(argv))
  assert.ok(argv.includes('-F') && argv.includes(devNull), JSON.stringify(argv))
  assert.ok(argv.includes('-T'), JSON.stringify(argv))
  assert.ok(argv.includes('--'), JSON.stringify(argv))
  const dd = argv.indexOf('--')
  assert.equal(argv[dd + 1], 'deploy@10.0.0.10')
  assert.equal(argv[dd - 2], '-p')
  assert.equal(argv[dd - 1], '22')
  assert.match(argv[dd + 2] ?? '', /^echo studio-ssh-probe-[0-9a-f]+$/)
  assert.ok(!argv.some((arg) => /StrictHostKeyChecking=(no|accept-new)|BatchMode=no/i.test(arg)))
  assert.equal(record.env.RELAY_TEST_SECRET, undefined)
  assert.equal(record.env.SSH_ASKPASS_REQUIRE, 'never')
  assert.equal(record.env.SSH_ASKPASS, undefined)

  // A changed host key in controlled known_hosts is blocked before spawning ssh.
  const secondKey = knownHostsLine('10.0.0.10', 22, 'fake-host-key-two')
  fs.writeFileSync(knownHosts, secondKey.line, 'utf8')
  const spawnCountBeforeBlocked = records().length
  const blocked = await write(app, 'POST', `${base}/${host.hostId}/test`, { expectedVersion: 1 })
  assert.equal(blocked.statusCode, 200, blocked.body)
  assert.equal(blocked.json().data.state, 'blocked')
  assert.equal(blocked.json().data.fingerprint, firstKey.fingerprint)
  assert.equal(blocked.json().data.observedFingerprint, secondKey.fingerprint)
  assert.match(blocked.json().data.reason, /指纹已变化|阻断/)
  assert.equal(records().length, spawnCountBeforeBlocked, 'blocked fingerprint must not launch ssh')
  const stillPinned = db.prepare('SELECT fingerprint FROM studio_ssh_hosts WHERE id = ?').get(host.hostId) as {
    fingerprint: string | null
  }
  assert.equal(stillPinned.fingerprint, firstKey.fingerprint)

  const staleTest = await write(app, 'POST', `${base}/${host.hostId}/test`, { expectedVersion: 0 })
  assert.equal(staleTest.statusCode, 400, staleTest.body)

  // Key auth passes only the controlled key path via -i and never exposes it in responses.
  const keyHostResponse = await write(app, 'POST', base, {
    name: 'key-host',
    address: '10.0.0.11',
    port: 2222,
    user: 'deploy',
    auth: 'key',
    credentialRef: keyFile,
  })
  assert.equal(keyHostResponse.statusCode, 201, keyHostResponse.body)
  const keyHost = keyHostResponse.json().data
  const keyHostEntry = knownHostsLine('10.0.0.11', 2222, 'fake-key-host-key')
  fs.writeFileSync(knownHosts, keyHostEntry.line, 'utf8')
  const keyTested = await write(app, 'POST', `${base}/${keyHost.hostId}/test`, { expectedVersion: 1 })
  assert.equal(keyTested.statusCode, 200, keyTested.body)
  assert.equal(keyTested.json().data.state, 'ok', keyTested.body)
  assert.equal(keyTested.json().data.fingerprint, keyHostEntry.fingerprint)
  assert.ok(!keyTested.body.includes(keyFile), 'key path must not be returned')
  assert.ok(!keyTested.body.includes(keyMaterial), 'key content must never leak')
  const keyRecord = records().at(-1)!
  const iIndex = keyRecord.argv.indexOf('-i')
  assert.ok(iIndex >= 0, JSON.stringify(keyRecord.argv))
  assert.equal(keyRecord.argv[iIndex + 1], keyFile)
  assert.ok(hasOpt(keyRecord.argv, 'IdentitiesOnly=yes'))
  assert.ok(!JSON.stringify(keyRecord.env).includes('SUPER_SECRET_KEY_MATERIAL'))
  assert.match(sshTarget(hostForArgs()), /^deploy@10\.0\.0\.10$/)

  // Failure sanitization and timeout.
  setMode('fail-hostkey')
  const failHostResponse = await write(app, 'POST', base, {
    name: 'bad-hostkey',
    address: '10.0.0.12',
    user: 'deploy',
    auth: 'agent',
  })
  const failHost = failHostResponse.json().data
  const failTest = await write(app, 'POST', `${base}/${failHost.hostId}/test`, { expectedVersion: 1 })
  assert.equal(failTest.statusCode, 200, failTest.body)
  assert.equal(failTest.json().data.state, 'failed')
  assert.match(failTest.json().data.reason, /主机密钥|校验/)
  assert.match(failTest.json().data.reason, /redacted-private-key/)
  assert.ok(!failTest.body.includes('SECRETKEYBASE64'))
  assert.ok(!failTest.body.includes('BEGIN OPENSSH PRIVATE KEY'))

  setMode('fail-auth')
  const failAuth = await write(app, 'POST', `${base}/${failHost.hostId}/test`, { expectedVersion: 1 })
  assert.equal(failAuth.statusCode, 200, failAuth.body)
  assert.equal(failAuth.json().data.state, 'failed')
  assert.match(failAuth.json().data.reason, /认证失败|Permission denied/)

  setMode('slow')
  const started = Date.now()
  const timedOut = await write(app, 'POST', `${base}/${failHost.hostId}/test`, { expectedVersion: 1 })
  const elapsed = Date.now() - started
  assert.equal(timedOut.statusCode, 200, timedOut.body)
  assert.equal(timedOut.json().data.state, 'failed')
  assert.match(timedOut.json().data.reason, /超时/)
  assert.ok(elapsed < 3000, `timeout took too long: ${elapsed}ms`)

  // Legacy password rows can be listed but never executed.
  const now = new Date().toISOString()
  db.prepare(
    `INSERT INTO studio_ssh_hosts(id, name, address, port, "user", auth, credential_ref, dir, jump_json, version, fingerprint, created_at, updated_at)
     VALUES ('HOST-LEGACY', 'legacy', '10.0.0.13', 22, 'deploy', 'password', 'hunter2-password', NULL, NULL, 1, NULL, ?, ?)`,
  ).run(now, now)
  const legacyList = await read(app, base)
  const legacy = legacyList.json().data.items.find((item: any) => item.hostId === 'HOST-LEGACY')
  assert.equal(legacy.supported, false)
  assert.ok(!legacyList.body.includes('hunter2-password'))
  const legacyTested = await write(app, 'POST', `${base}/HOST-LEGACY/test`, { expectedVersion: 1 })
  assert.equal(legacyTested.statusCode, 200, legacyTested.body)
  assert.equal(legacyTested.json().data.state, 'failed')
  assert.match(legacyTested.json().data.reason, /不支持|密码/)
  assert.ok(!legacyTested.body.includes('hunter2-password'))
  const legacyExec = await write(app, 'POST', `${base}/HOST-LEGACY/exec`, { command: 'echo nope' })
  assert.equal(legacyExec.statusCode, 422, legacyExec.body)
  assert.equal(legacyExec.json().error.code, 'ACTION_NOT_AVAILABLE')
  assert.ok(!legacyExec.body.includes('hunter2-password'))

  assert.equal(sanitizeSshText('key at C:\\x\n-----BEGIN RSA PRIVATE KEY-----\nabc\n-----END RSA PRIVATE KEY-----'), 'key at C:\\x\n[redacted-private-key]')
  const builtEnv = buildSshEnv({ FAKE: '1' }, { PATH: 'p', RELAY_TEST_SECRET: 'no', SSH_ASKPASS: 'bad' })
  assert.equal(builtEnv.FAKE, '1')
  assert.equal(builtEnv.RELAY_TEST_SECRET, undefined)
  assert.equal(builtEnv.SSH_ASKPASS, undefined)
  assert.equal(builtEnv.SSH_ASKPASS_REQUIRE, 'never')
})

test('SSH remote exec runs real argv, validates cwd, reports exit codes and kills timeouts', async (context) => {
  const env = await setup(context, { execTimeoutMs: 2000 })
  const { app, records, setMode, knownHosts } = env
  const base = '/api/v1/studio/ssh-hosts'
  const created = await write(app, 'POST', base, {
    name: 'prod',
    address: '10.0.0.10',
    user: 'deploy',
    auth: 'agent',
  })
  const host = created.json().data
  const key = knownHostsLine('10.0.0.10', 22, 'exec-host-key')
  fs.writeFileSync(knownHosts, key.line, 'utf8')

  const ran = await write(app, 'POST', `${base}/${host.hostId}/exec`, { command: 'echo hello' })
  assert.equal(ran.statusCode, 200, ran.body)
  const output = ran.json().data
  assert.equal(output.state, 'completed')
  assert.equal(output.exitCode, 0)
  assert.equal(output.stdout, 'hello\n')
  assert.equal(output.timedOut, false)
  const record = records().at(-1)!
  const dd = record.argv.indexOf('--')
  assert.equal(record.argv[dd + 1], 'deploy@10.0.0.10')
  assert.equal(record.argv[dd + 2], 'echo hello')
  assert.ok(hasOpt(record.argv, 'StrictHostKeyChecking=yes'))
  assert.ok(hasOpt(record.argv, 'BatchMode=yes'))

  const badCwd = await write(app, 'POST', `${base}/${host.hostId}/exec`, { command: 'echo hi', cwd: 'relative' })
  assert.equal(badCwd.statusCode, 400, badCwd.body)
  const emptyCommand = await write(app, 'POST', `${base}/${host.hostId}/exec`, { command: '   ' })
  assert.equal(emptyCommand.statusCode, 400, emptyCommand.body)
  const nulCommand = await write(app, 'POST', `${base}/${host.hostId}/exec`, { command: 'echo\u0000x' })
  assert.equal(nulCommand.statusCode, 400, nulCommand.body)

  // Pure argv builder verifies remote cwd is shell-quoted, including single quotes.
  const hostRow = hostForArgs()
  const execArgs = buildSshExecArgs(
    hostRow,
    { knownHostsFile: knownHosts, connectTimeoutMs: 1000, keyPath: null, platform: process.platform },
    `cd -- ${shellQuote("/tmp/a'b")} && echo ok`,
  )
  assert.equal(execArgs.at(-1), "cd -- '/tmp/a'\\''b' && echo ok")
  const testArgs = buildSshTestArgs(
    hostRow,
    { knownHostsFile: knownHosts, connectTimeoutMs: 1000, keyPath: null, platform: process.platform },
    'marker',
  )
  assert.equal(testArgs.at(-1), 'echo marker')
  const shellArgs = buildSshShellArgs(
    hostRow,
    { knownHostsFile: knownHosts, connectTimeoutMs: 1000, keyPath: null, platform: process.platform },
  )
  assert.equal(shellArgs.at(-1), 'deploy@10.0.0.10')
  const forwardArgs = buildSshForwardArgs(
    hostRow,
    { knownHostsFile: knownHosts, connectTimeoutMs: 1000, keyPath: null, platform: process.platform },
    { mode: 'local', localHost: '127.0.0.1', localPort: 18080, remoteHost: '127.0.0.1', remotePort: 80 },
  )
  assert.ok(forwardArgs.includes('-L'))
  assert.equal(forwardArgs[forwardArgs.indexOf('-L') + 1], '127.0.0.1:18080:127.0.0.1:80')
  assert.ok(forwardArgs.indexOf('-L') < forwardArgs.indexOf('--'))

  setMode('exit7')
  const exitSeven = await write(app, 'POST', `${base}/${host.hostId}/exec`, { command: 'echo fail' })
  assert.equal(exitSeven.statusCode, 200, exitSeven.body)
  assert.equal(exitSeven.json().data.state, 'exited')
  assert.equal(exitSeven.json().data.exitCode, 7)
  assert.match(exitSeven.json().data.stderr, /remote error/)

  setMode('slow')
  const started = Date.now()
  const timedOut = await write(app, 'POST', `${base}/${host.hostId}/exec`, {
    command: 'echo slow',
    timeoutMs: 200,
  })
  const elapsed = Date.now() - started
  assert.equal(timedOut.statusCode, 200, timedOut.body)
  assert.equal(timedOut.json().data.state, 'timed_out')
  assert.equal(timedOut.json().data.timedOut, true)
  assert.ok(elapsed < 3000, `exec timeout took too long: ${elapsed}ms`)
})

test('SSH interactive shell streams stdin/stdout, cancels, closes and blocks host deletion while active', async (context) => {
  const env = await setup(context)
  const { app } = env
  const base = '/api/v1/studio/ssh-hosts'
  const created = await write(app, 'POST', base, {
    name: 'prod',
    address: '10.0.0.10',
    user: 'deploy',
    auth: 'agent',
  })
  const host = created.json().data
  const shellResponse = await write(app, 'POST', `${base}/${host.hostId}/shell`, {})
  assert.equal(shellResponse.statusCode, 201, shellResponse.body)
  const shell = shellResponse.json().data
  assert.match(shell.sessionId, /^SESS-/)
  assert.equal(shell.state, 'running')
  assert.equal(shell.pty, false)
  assert.match(shell.limitation, /PTY/)
  const first = await waitForOutput(app, shell.sessionId, 0, 'fake-ssh ready')
  const second = await waitForOutput(app, shell.sessionId, first.next, 'fake-ssh', 50).catch(() => ({
    output: '',
    next: first.next,
  }))
  assert.equal(second.output, '', 'cursor polling must not replay already-read output')
  const inputResponse = await write(app, 'POST', `/api/v1/studio/ssh-sessions/${shell.sessionId}/input`, {
    data: 'hello\n',
  })
  assert.equal(inputResponse.statusCode, 200, inputResponse.body)
  assert.equal(inputResponse.json().data.accepted, true)
  const echoed = await waitForOutput(app, shell.sessionId, first.next, 'echo:hello')
  assert.match(echoed.output, /echo:hello/)
  const activeDelete = await write(app, 'DELETE', `${base}/${host.hostId}`, { expectedVersion: 1 })
  assert.equal(activeDelete.statusCode, 409, activeDelete.body)
  assert.equal(activeDelete.json().error.code, 'RESOURCE_IN_USE')
  const closed = await write(app, 'POST', `/api/v1/studio/ssh-sessions/${shell.sessionId}/close`, {})
  assert.equal(closed.statusCode, 200, closed.body)
  assert.equal(closed.json().data.state, 'closed')
  const afterClose = await write(app, 'POST', `/api/v1/studio/ssh-sessions/${shell.sessionId}/input`, {
    data: 'late\n',
  })
  assert.equal(afterClose.statusCode, 422, afterClose.body)
  const cancelCreate = await write(app, 'POST', `${base}/${host.hostId}/shell`, {})
  assert.equal(cancelCreate.statusCode, 201, cancelCreate.body)
  const cancellable = cancelCreate.json().data
  await waitForOutput(app, cancellable.sessionId, 0, 'fake-ssh ready')
  const canceled = await write(app, 'POST', `/api/v1/studio/ssh-sessions/${cancellable.sessionId}/cancel`, {})
  assert.equal(canceled.statusCode, 200, canceled.body)
  assert.equal(canceled.json().data.state, 'canceled')
  const afterCancel = await write(app, 'POST', `/api/v1/studio/ssh-sessions/${cancellable.sessionId}/input`, {
    data: 'late\n',
  })
  assert.equal(afterCancel.statusCode, 422, afterCancel.body)

  const missing = await read(app, '/api/v1/studio/ssh-sessions/SESS-MISSING')
  assert.equal(missing.statusCode, 404, missing.body)
  const deleteNow = await write(app, 'DELETE', `${base}/${host.hostId}`, { expectedVersion: 1 })
  assert.equal(deleteNow.statusCode, 200, deleteNow.body)
})

test('SSH port forwarding spawns -L/-R, rejects conflicts/failures and releases on delete', async (context) => {
  const env = await setup(context)
  const { app, records, setMode, knownHosts } = env
  const base = '/api/v1/studio/ssh-hosts'
  const created = await write(app, 'POST', base, {
    name: 'prod',
    address: '10.0.0.10',
    user: 'deploy',
    auth: 'agent',
  })
  const host = created.json().data
  fs.writeFileSync(knownHosts, knownHostsLine('10.0.0.10', 22, 'forward-host-key').line, 'utf8')

  const local = await write(app, 'POST', `${base}/${host.hostId}/forward`, {
    localPort: 18080,
    remotePort: 80,
    remoteHost: '127.0.0.1',
  })
  assert.equal(local.statusCode, 201, local.body)
  const localForward = local.json().data
  assert.match(localForward.forwardId, /^FWD-/)
  assert.equal(localForward.state, 'active')
  assert.equal(localForward.mode, 'local')
  assert.equal(localForward.bindHost, '127.0.0.1')
  assert.equal(localForward.localHost, '127.0.0.1')
  const localRecord = records().at(-1)!
  assert.ok(localRecord.argv.includes('-N'))
  assert.ok(localRecord.argv.includes('-L'))
  assert.equal(localRecord.argv[localRecord.argv.indexOf('-L') + 1], '127.0.0.1:18080:127.0.0.1:80')
  assert.ok(hasOpt(localRecord.argv, 'ExitOnForwardFailure=yes'))
  assert.ok(hasOpt(localRecord.argv, 'StrictHostKeyChecking=yes'))
  assert.ok(localRecord.argv.indexOf('-L') < localRecord.argv.indexOf('--'))

  const conflict = await write(app, 'POST', `${base}/${host.hostId}/forward`, {
    localPort: 18080,
    remotePort: 81,
  })
  assert.equal(conflict.statusCode, 409, conflict.body)
  assert.equal(conflict.json().error.code, 'RESOURCE_IN_USE')

  const remote = await write(app, 'POST', `${base}/${host.hostId}/forward`, {
    mode: 'remote',
    localPort: 5432,
    remotePort: 18081,
  })
  assert.equal(remote.statusCode, 201, remote.body)
  const remoteForward = remote.json().data
  assert.equal(remoteForward.mode, 'remote')
  const remoteRecord = records().at(-1)!
  assert.ok(remoteRecord.argv.includes('-R'))
  assert.equal(remoteRecord.argv[remoteRecord.argv.indexOf('-R') + 1], '127.0.0.1:18081:127.0.0.1:5432')

  const badPort = await write(app, 'POST', `${base}/${host.hostId}/forward`, {
    localPort: 0,
    remotePort: 80,
  })
  assert.equal(badPort.statusCode, 400, badPort.body)
  const badHost = await write(app, 'POST', `${base}/${host.hostId}/forward`, {
    localPort: 18082,
    remotePort: 80,
    remoteHost: 'bad host:80',
  })
  assert.equal(badHost.statusCode, 400, badHost.body)

  const list = await read(app, `${base}/${host.hostId}/forwards`)
  assert.equal(list.statusCode, 200, list.body)
  assert.equal(list.json().data.items.length, 2)

  const activeDelete = await write(app, 'DELETE', `${base}/${host.hostId}`, { expectedVersion: 1 })
  assert.equal(activeDelete.statusCode, 409, activeDelete.body)

  const stoppedLocal = await write(app, 'DELETE', `/api/v1/studio/ssh-forwards/${localForward.forwardId}`)
  assert.equal(stoppedLocal.statusCode, 200, stoppedLocal.body)
  assert.equal(stoppedLocal.json().data.removed, true)
  assert.equal(stoppedLocal.json().data.state, 'stopped')
  const fetched = await read(app, `/api/v1/studio/ssh-forwards/${localForward.forwardId}`)
  assert.equal(fetched.statusCode, 200, fetched.body)
  assert.equal(fetched.json().data.state, 'stopped')

  const stoppedRemote = await write(app, 'DELETE', `/api/v1/studio/ssh-forwards/${remoteForward.forwardId}`)
  assert.equal(stoppedRemote.statusCode, 200, stoppedRemote.body)
  assert.equal(stoppedRemote.json().data.state, 'stopped')

  const deleteHost = await write(app, 'DELETE', `${base}/${host.hostId}`, { expectedVersion: 1 })
  assert.equal(deleteHost.statusCode, 200, deleteHost.body)

  // Failing forward startup is surfaced as an API error with sanitized output.
  const secondHostResponse = await write(app, 'POST', base, {
    name: 'bad-forward',
    address: '10.0.0.20',
    user: 'deploy',
    auth: 'agent',
  })
  const secondHost = secondHostResponse.json().data
  setMode('fail-forward')
  const failed = await write(app, 'POST', `${base}/${secondHost.hostId}/forward`, {
    localPort: 18090,
    remotePort: 80,
  })
  assert.equal(failed.statusCode, 502, failed.body)
  assert.equal(failed.json().error.code, 'ACTION_NOT_READY')
  assert.match(failed.json().error.message, /转发启动失败/)
  const failedList = await read(app, `${base}/${secondHost.hostId}/forwards`)
  assert.equal(failedList.json().data.items.length, 0)
  const missingForward = await read(app, '/api/v1/studio/ssh-forwards/FWD-MISSING')
  assert.equal(missingForward.statusCode, 404, missingForward.body)
})

function remoteLocal(remoteRoot: string, remotePath: string): string {
  return path.join(remoteRoot, ...remotePath.split('/').filter(Boolean))
}

test('SSH remote filesystem confines paths, transfers base64 chunks, enforces atomic write conflicts and idempotency', async (context) => {
  const env = await setup(context, { maxListEntries: 3 })
  const { app, records, remoteRoot, setMode } = env
  const base = '/api/v1/studio/ssh-hosts'
  const projectDir = remoteLocal(remoteRoot, '/srv/app')
  fs.mkdirSync(path.join(projectDir, 'sub'), { recursive: true })
  fs.writeFileSync(path.join(projectDir, 'hello.txt'), 'hello remote\n', 'utf8')
  fs.writeFileSync(path.join(projectDir, 'sub', 'nested.txt'), 'nested file\n', 'utf8')
  fs.writeFileSync(path.join(projectDir, '.hidden'), 'hidden\n', 'utf8')
  fs.writeFileSync(path.join(projectDir, 'other.txt'), 'other\n', 'utf8')
  fs.writeFileSync(path.join(projectDir, 'binary.bin'), Buffer.from([0xff, 0xfe, 0x00, 0x80]))
  fs.writeFileSync(path.join(projectDir, 'nul.txt'), 'a\u0000b', 'utf8')
  const bigText = 'big line\n'.repeat(30_000)
  fs.writeFileSync(path.join(projectDir, 'too-big.txt'), bigText, 'utf8')

  const created = await write(app, 'POST', base, {
    name: 'workspace',
    address: '10.0.0.30',
    user: 'deploy',
    auth: 'agent',
    dir: '/srv/app',
  })
  assert.equal(created.statusCode, 201, created.body)
  const host = created.json().data
  const hostBase = `${base}/${host.hostId}`
  const fsBase = `${hostBase}/fs`

  // List root via host.dir, with directory-first ordering and entry limit.
  const listed = await read(app, `${fsBase}/list`)
  assert.equal(listed.statusCode, 200, listed.body)
  const listData = listed.json().data
  assert.equal(listData.root, '/srv/app')
  assert.equal(listData.path, '')
  assert.equal(listData.truncated, true, 'more than maxListEntries entries should set truncated')
  assert.equal(listData.entries.length, 3)
  assert.ok(listData.entries.every((entry: any, index: number) => index === 0 || listData.entries[index - 1].type === 'dir' || entry.type !== 'dir'))
  const listRecord = records().at(-1)!
  const fixedListScript = buildRemoteWorkspaceScript('fs-list')
  assert.equal(listRecord.argv.at(-1), fixedListScript)
  assert.ok(!listRecord.argv.join(' ').includes('hello.txt'))
  assert.ok(hasOpt(listRecord.argv, 'StrictHostKeyChecking=yes'))
  assert.ok(hasOpt(listRecord.argv, 'BatchMode=yes'))
  assert.ok(hasOpt(listRecord.argv, 'UserKnownHostsFile=' + env.knownHosts))
  const listLines = (listRecord.stdin ?? '').split('\n')
  assert.equal(Buffer.from(listLines[0]!, 'base64').toString('utf8'), '/srv/app')
  assert.equal(Buffer.from(listLines[1]!, 'base64').toString('utf8'), '')
  assert.equal(listLines[2], '3')

  const subList = await read(app, `${fsBase}/list?path=sub`)
  assert.equal(subList.statusCode, 200, subList.body)
  assert.deepEqual(
    subList.json().data.entries.map((entry: any) => [entry.name, entry.type]),
    [['nested.txt', 'file']],
  )
  assert.equal(subList.json().data.entries[0].path, 'sub/nested.txt')

  // Local path validation rejects traversal/absolute paths before spawning ssh.
  const beforeInvalid = records().length
  for (const badPath of ['../etc', 'a/../../b', '/etc/passwd', 'a\\b', '.', '']) {
    const response = await read(app, `${fsBase}/list?path=${encodeURIComponent(badPath)}`)
    if (badPath === '') {
      assert.equal(response.statusCode, 200, response.body)
    } else {
      assert.equal(response.statusCode, 400, `${badPath} => ${response.body}`)
    }
  }
  assert.equal(records().length, beforeInvalid + 1, 'empty path is allowed as root; other invalid paths must not spawn ssh')

  // Host without dir requires an explicit project root.
  const noDirCreated = await write(app, 'POST', base, {
    name: 'no-dir',
    address: '10.0.0.31',
    user: 'deploy',
    auth: 'agent',
  })
  const noDirHost = noDirCreated.json().data
  const noRoot = await read(app, `${base}/${noDirHost.hostId}/fs/list`)
  assert.equal(noRoot.statusCode, 400, noRoot.body)
  const explicitRoot = await read(app, `${base}/${noDirHost.hostId}/fs/list?root=${encodeURIComponent('/srv/app')}`)
  assert.equal(explicitRoot.statusCode, 200, explicitRoot.body)
  assert.equal(explicitRoot.json().data.root, '/srv/app')
  const relativeRoot = await read(app, `${base}/${noDirHost.hostId}/fs/list?root=${encodeURIComponent('relative/root')}`)
  assert.equal(relativeRoot.statusCode, 400, relativeRoot.body)
  const dotDotRoot = await read(app, `${base}/${noDirHost.hostId}/fs/list?root=${encodeURIComponent('/srv/../etc')}`)
  assert.equal(dotDotRoot.statusCode, 400, dotDotRoot.body)

  // Read a UTF-8 file; verify content is transferred via base64 stdin only.
  const readHello = await read(app, `${fsBase}/read?path=hello.txt`)
  assert.equal(readHello.statusCode, 200, readHello.body)
  const readData = readHello.json().data
  assert.equal(readData.content, 'hello remote\n')
  assert.equal(readData.size, 13)
  assert.equal(readData.encoding, 'utf8')
  assert.match(readData.sha256, /^[0-9a-f]{64}$/)
  const readRecord = records().at(-1)!
  assert.equal(readRecord.argv.at(-1), buildRemoteWorkspaceScript('fs-read'))
  assert.ok(!readRecord.argv.join(' ').includes('hello.txt'))
  assert.ok(!readRecord.argv.join(' ').includes('hello remote'))
  const readLines = (readRecord.stdin ?? '').split('\n')
  assert.equal(Buffer.from(readLines[0]!, 'base64').toString('utf8'), '/srv/app')
  assert.equal(Buffer.from(readLines[1]!, 'base64').toString('utf8'), 'hello.txt')
  assert.equal(readLines[2], String(256 * 1024))

  const missing = await read(app, `${fsBase}/read?path=missing.txt`)
  assert.equal(missing.statusCode, 404, missing.body)
  const binaryRead = await read(app, `${fsBase}/read?path=binary.bin`)
  assert.equal(binaryRead.statusCode, 422, binaryRead.body)
  const nulRead = await read(app, `${fsBase}/read?path=nul.txt`)
  assert.equal(nulRead.statusCode, 422, nulRead.body)
  const tooBigRead = await read(app, `${fsBase}/read?path=too-big.txt`)
  assert.equal(tooBigRead.statusCode, 413, tooBigRead.body)

  // Symlink/junction escape is rejected by the remote confinement check.
  const outsideDir = path.join(env.root, 'outside')
  fs.mkdirSync(outsideDir, { recursive: true })
  fs.writeFileSync(path.join(outsideDir, 'secret.txt'), 'outside secret\n', 'utf8')
  let symlinkReady = false
  try {
    fs.symlinkSync(outsideDir, path.join(projectDir, 'escape'), process.platform === 'win32' ? 'junction' : 'dir')
    symlinkReady = true
  } catch {
    symlinkReady = false
  }
  if (symlinkReady) {
    const escapedList = await read(app, `${fsBase}/list?path=escape`)
    assert.equal(escapedList.statusCode, 403, escapedList.body)
    assert.equal(escapedList.json().error.code, 'PATH_NOT_ALLOWED')
    const escapedRead = await read(app, `${fsBase}/read?path=escape/secret.txt`)
    assert.equal(escapedRead.statusCode, 403, escapedRead.body)
    const escapedWrite = await write(app, 'POST', `${fsBase}/write`, {
      path: 'escape/secret.txt',
      content: 'overwrite\n',
    })
    assert.equal(escapedWrite.statusCode, 403, escapedWrite.body)
    assert.equal(fs.readFileSync(path.join(outsideDir, 'secret.txt'), 'utf8'), 'outside secret\n')
  }

  // Write with expected SHA conflict, then successful chunked atomic update.
  const wrongSha = '0'.repeat(64)
  const conflict = await write(app, 'POST', `${fsBase}/write`, {
    path: 'hello.txt',
    content: 'overwrite\n',
    expectedSha256: wrongSha,
  })
  assert.equal(conflict.statusCode, 409, conflict.body)
  assert.equal(conflict.json().error.code, 'TARGET_CHANGED')
  assert.equal(fs.readFileSync(path.join(projectDir, 'hello.txt'), 'utf8'), 'hello remote\n')
  assert.deepEqual(
    fs.readdirSync(projectDir).filter((name) => name.startsWith('.studio-tmp')),
    [],
  )

  const createResponse = await write(app, 'POST', `${fsBase}/write`, {
    path: 'new.txt',
    content: 'created\n',
    expectedSha256: null,
  })
  assert.equal(createResponse.statusCode, 200, createResponse.body)
  assert.equal(fs.readFileSync(path.join(projectDir, 'new.txt'), 'utf8'), 'created\n')
  const createAgain = await write(app, 'POST', `${fsBase}/write`, {
    path: 'new.txt',
    content: 'created again\n',
    expectedSha256: null,
  })
  assert.equal(createAgain.statusCode, 409, createAgain.body)
  assert.equal(fs.readFileSync(path.join(projectDir, 'new.txt'), 'utf8'), 'created\n')

  const chunkedText = `chunked-${'远程内容'.repeat(1000)}-${'x'.repeat(25_000)}`
  const chunkedSha = createHash('sha256').update(Buffer.from(chunkedText, 'utf8')).digest('hex')
  const idemKey = key('idem-write')
  const written = await write(
    app,
    'POST',
    `${fsBase}/write`,
    { path: 'sub/nested.txt', content: chunkedText, expectedSha256: readHello.json().data.sha256 },
    idemKey,
  )
  // Wrong expected sha for nested.txt (hello's sha) must conflict.
  assert.equal(written.statusCode, 409, written.body)

  const nestedRead = await read(app, `${fsBase}/read?path=sub/nested.txt`)
  const nestedSha = nestedRead.json().data.sha256 as string
  const recordCountBeforeWrite = records().length
  const updated = await write(
    app,
    'POST',
    `${fsBase}/write`,
    { path: 'sub/nested.txt', content: chunkedText, expectedSha256: nestedSha },
    idemKey,
  )
  assert.equal(updated.statusCode, 200, updated.body)
  const updatedData = updated.json().data
  assert.equal(updatedData.sha256, chunkedSha)
  assert.equal(updatedData.size, Buffer.byteLength(chunkedText, 'utf8'))
  assert.equal(fs.readFileSync(path.join(projectDir, 'sub', 'nested.txt'), 'utf8'), chunkedText)
  assert.equal(records().length, recordCountBeforeWrite + 1)
  const writeRecord = records().at(-1)!
  const fixedWriteScript = buildRemoteWorkspaceScript('fs-write')
  assert.equal(writeRecord.argv.at(-1), fixedWriteScript)
  assert.ok(!writeRecord.argv.join(' ').includes('chunked-'))
  assert.ok(!writeRecord.argv.join(' ').includes('nested.txt'))
  const writeLines = (writeRecord.stdin ?? '').split('\n')
  assert.equal(Buffer.from(writeLines[0]!, 'base64').toString('utf8'), '/srv/app')
  assert.equal(Buffer.from(writeLines[1]!, 'base64').toString('utf8'), 'sub/nested.txt')
  assert.equal(writeLines[2], nestedSha)
  assert.equal(writeLines[3], String(256 * 1024))
  const chunkLines = writeLines.slice(4, -1)
  assert.ok(chunkLines.length >= 3, `expected base64 chunks, got ${chunkLines.length}`)
  const decoded = Buffer.concat(chunkLines.map((line) => Buffer.from(line, 'base64'))).toString('utf8')
  assert.equal(decoded, chunkedText)

  // Replaying the same Idempotency-Key/body returns the cached response without respawning ssh.
  const countAfterWrite = records().length
  const replayed = await write(
    app,
    'POST',
    `${fsBase}/write`,
    { path: 'sub/nested.txt', content: chunkedText, expectedSha256: nestedSha },
    idemKey,
  )
  assert.equal(replayed.statusCode, 200, replayed.body)
  assert.deepEqual(replayed.json().data, updated.json().data)
  assert.equal(records().length, countAfterWrite, 'idempotent replay must not spawn ssh again')

  // Size/path validation before spawn.
  const tooBigWrite = await write(app, 'POST', `${fsBase}/write`, {
    path: 'big.txt',
    content: 'a'.repeat(256 * 1024 + 1),
  })
  assert.equal(tooBigWrite.statusCode, 400, tooBigWrite.body)
  const nulContent = await write(app, 'POST', `${fsBase}/write`, { path: 'nul.txt', content: 'a\u0000b' })
  assert.equal(nulContent.statusCode, 400, nulContent.body)
  const badExpected = await write(app, 'POST', `${fsBase}/write`, {
    path: 'hello.txt',
    content: 'x',
    expectedSha256: 'not-a-sha',
  })
  assert.equal(badExpected.statusCode, 400, badExpected.body)
  const traversalWrite = await write(app, 'POST', `${fsBase}/write`, { path: '../outside.txt', content: 'x' })
  assert.equal(traversalWrite.statusCode, 400, traversalWrite.body)

  // Remote failure after temp creation leaves no temp file behind.
  setMode('fail-write-temp')
  const failedWrite = await write(app, 'POST', `${fsBase}/write`, { path: 'hello.txt', content: 'new\n' })
  assert.equal(failedWrite.statusCode, 502, failedWrite.body)
  assert.equal(fs.readFileSync(path.join(projectDir, 'hello.txt'), 'utf8'), 'hello remote\n')
  assert.deepEqual(
    fs.readdirSync(projectDir).filter((name) => name.startsWith('.studio-tmp')),
    [],
  )

  // Failure messages are sanitized (no private key material).
  setMode('fail-workspace-key')
  const sanitizedRead = await read(app, `${fsBase}/read?path=hello.txt`)
  assert.equal(sanitizedRead.statusCode, 502, sanitizedRead.body)
  assert.ok(!sanitizedRead.body.includes('WSECRETKEYBASE64'))
  assert.ok(!sanitizedRead.body.includes('BEGIN OPENSSH PRIVATE KEY'))
  assert.match(sanitizedRead.body, /redacted-private-key/)
  setMode('ok')
})

test('SSH remote filesystem times out stalled workspace operations and cleans up the child', async (context) => {
  const env = await setup(context, { execTimeoutMs: 400 })
  const { app, remoteRoot, setMode } = env
  const projectDir = remoteLocal(remoteRoot, '/srv/app')
  fs.mkdirSync(projectDir, { recursive: true })
  const created = await write(app, 'POST', '/api/v1/studio/ssh-hosts', {
    name: 'timeout-host',
    address: '10.0.0.32',
    user: 'deploy',
    auth: 'agent',
    dir: '/srv/app',
  })
  const host = created.json().data
  setMode('slow-workspace')
  const started = Date.now()
  const timedOut = await read(app, `/api/v1/studio/ssh-hosts/${host.hostId}/fs/list`)
  const elapsed = Date.now() - started
  assert.equal(timedOut.statusCode, 504, timedOut.body)
  assert.equal(timedOut.json().error.code, 'ACTION_NOT_READY')
  assert.ok(elapsed < 3000, `workspace timeout took too long: ${elapsed}ms`)
})

test('SSH remote git status/branches and worktree add/remove are confined, explicit and report real output', async (context) => {
  const env = await setup(context)
  const { app, records, remoteRoot, setMode } = env
  const base = '/api/v1/studio/ssh-hosts'
  const srvDir = remoteLocal(remoteRoot, '/srv')
  fs.mkdirSync(srvDir, { recursive: true })
  const repoDir = createTempGitRepo(srvDir, 'app')
  assert.equal(path.basename(repoDir), 'app')
  const created = await write(app, 'POST', base, {
    name: 'git-host',
    address: '10.0.0.40',
    user: 'deploy',
    auth: 'agent',
    dir: '/srv/app',
  })
  assert.equal(created.statusCode, 201, created.body)
  const host = created.json().data
  const gitBase = `${base}/${host.hostId}/git`

  const status = await read(app, `${gitBase}/status`)
  assert.equal(status.statusCode, 200, status.body)
  const statusData = status.json().data
  assert.equal(statusData.ok, true)
  assert.equal(statusData.state, 'completed')
  assert.equal(statusData.exitCode, 0)
  assert.equal(statusData.branch, 'main')
  assert.equal(statusData.clean, true)
  assert.deepEqual(statusData.changes, [])
  assert.match(statusData.stdout, /## main/)
  const statusRecord = records().at(-1)!
  assert.equal(statusRecord.argv.at(-1), buildRemoteWorkspaceScript('git-status'))
  assert.ok(!statusRecord.argv.join(' ').includes('/srv/app'))
  assert.equal(Buffer.from((statusRecord.stdin ?? '').split('\n')[0]!, 'base64').toString('utf8'), '/srv/app')

  fs.writeFileSync(path.join(repoDir, 'untracked.txt'), 'untracked\n', 'utf8')
  const dirtyStatus = await read(app, `${gitBase}/status`)
  assert.equal(dirtyStatus.statusCode, 200, dirtyStatus.body)
  assert.equal(dirtyStatus.json().data.ok, true)
  assert.equal(dirtyStatus.json().data.clean, false)
  assert.deepEqual(dirtyStatus.json().data.changes, [{ status: '??', path: 'untracked.txt' }])

  const branches = await read(app, `${gitBase}/branches`)
  assert.equal(branches.statusCode, 200, branches.body)
  assert.equal(branches.json().data.ok, true)
  assert.equal(branches.json().data.current, 'main')
  assert.deepEqual(branches.json().data.branches, ['main'])
  assert.match(branches.json().data.stdout, /\* main/)

  const initialWorktrees = await read(app, `${gitBase}/worktrees`)
  assert.equal(initialWorktrees.statusCode, 200, initialWorktrees.body)
  assert.equal(initialWorktrees.json().data.ok, true)
  assert.equal(initialWorktrees.json().data.items.length, 1)
  assert.equal(initialWorktrees.json().data.items[0].branch, 'main')

  // Worktree path traversal is rejected locally before spawning ssh.
  const beforeBadAdd = records().length
  const badPathAdd = await write(app, 'POST', `${gitBase}/worktrees`, {
    path: '../outside-worktree',
    mode: 'new',
    branch: 'feature-bad',
  })
  assert.equal(badPathAdd.statusCode, 400, badPathAdd.body)
  const missingBranch = await write(app, 'POST', `${gitBase}/worktrees`, { path: 'worktrees/x', mode: 'new' })
  assert.equal(missingBranch.statusCode, 400, missingBranch.body)
  const badBranch = await write(app, 'POST', `${gitBase}/worktrees`, {
    path: 'worktrees/x',
    mode: 'new',
    branch: '-bad',
  })
  assert.equal(badBranch.statusCode, 400, badBranch.body)
  assert.equal(records().length, beforeBadAdd, 'invalid worktree input must not spawn ssh')

  // Add a new branch worktree inside the controlled root.
  const added = await write(app, 'POST', `${gitBase}/worktrees`, {
    path: 'worktrees/feat',
    mode: 'new',
    branch: 'feature-one',
    startPoint: 'HEAD',
  })
  assert.equal(added.statusCode, 200, added.body)
  const addedData = added.json().data
  assert.equal(addedData.ok, true)
  assert.equal(addedData.exitCode, 0)
  assert.equal(addedData.path, 'worktrees/feat')
  const localWorktree = path.join(repoDir, 'worktrees', 'feat')
  assert.ok(fs.existsSync(localWorktree), 'worktree directory should be created')
  const addRecord = records().at(-1)!
  assert.equal(addRecord.argv.at(-1), buildRemoteWorkspaceScript('git-worktree-add'))
  assert.ok(!addRecord.argv.join(' ').includes('feature-one'))
  assert.ok(!addRecord.argv.join(' ').includes('worktrees/feat'))
  const addLines = (addRecord.stdin ?? '').split('\n')
  assert.equal(Buffer.from(addLines[0]!, 'base64').toString('utf8'), '/srv/app')
  assert.equal(Buffer.from(addLines[1]!, 'base64').toString('utf8'), 'worktrees/feat')
  assert.equal(addLines[2], 'new')
  assert.equal(Buffer.from(addLines[3]!, 'base64').toString('utf8'), 'feature-one')
  assert.equal(Buffer.from(addLines[4]!, 'base64').toString('utf8'), 'HEAD')

  const afterAddStatus = await read(app, `${gitBase}/status`)
  assert.equal(afterAddStatus.json().data.branch, 'main')
  const afterAddBranches = await read(app, `${gitBase}/branches`)
  assert.ok(afterAddBranches.json().data.branches.includes('feature-one'))
  const afterAddWorktrees = await read(app, `${gitBase}/worktrees`)
  assert.equal(afterAddWorktrees.json().data.items.length, 2)
  assert.ok(afterAddWorktrees.json().data.items.some((item: any) => item.branch === 'feature-one'))

  // Adding at an existing path is rejected and leaves the worktree intact.
  const duplicateAdd = await write(app, 'POST', `${gitBase}/worktrees`, {
    path: 'worktrees/feat',
    mode: 'detached',
  })
  assert.equal(duplicateAdd.statusCode, 409, duplicateAdd.body)
  assert.equal(duplicateAdd.json().error.code, 'RESOURCE_IN_USE')
  assert.ok(fs.existsSync(localWorktree))

  // Git failure is returned honestly (non-zero exit code + real stderr), not faked.
  const failedAdd = await write(app, 'POST', `${gitBase}/worktrees`, {
    path: 'worktrees/feat2',
    mode: 'new',
    branch: 'feature-one',
  })
  assert.equal(failedAdd.statusCode, 200, failedAdd.body)
  assert.equal(failedAdd.json().data.ok, false)
  assert.equal(failedAdd.json().data.state, 'failed')
  assert.notEqual(failedAdd.json().data.exitCode, 0)
  assert.match(failedAdd.json().data.stderr, /already exists|fatal|error/i)
  assert.equal(fs.existsSync(path.join(repoDir, 'worktrees', 'feat2')), false)

  // Removing requires explicit confirmation.
  const noConfirm = await write(app, 'DELETE', `${gitBase}/worktrees`, { path: 'worktrees/feat', confirm: false })
  assert.equal(noConfirm.statusCode, 400, noConfirm.body)
  assert.equal(noConfirm.json().error.code, 'VALIDATION_ERROR')
  const missingConfirm = await write(app, 'DELETE', `${gitBase}/worktrees`, { path: 'worktrees/feat' })
  assert.equal(missingConfirm.statusCode, 400, missingConfirm.body)
  assert.ok(fs.existsSync(localWorktree))
  const rootRemove = await write(app, 'DELETE', `${gitBase}/worktrees`, { path: '.', confirm: true })
  assert.equal(rootRemove.statusCode, 400, rootRemove.body)

  // A dirty worktree cannot be removed (no --force); git's real error is surfaced.
  fs.writeFileSync(path.join(localWorktree, 'dirty.txt'), 'dirty\n', 'utf8')
  const dirtyRemove = await write(app, 'DELETE', `${gitBase}/worktrees`, { path: 'worktrees/feat', confirm: true })
  assert.equal(dirtyRemove.statusCode, 200, dirtyRemove.body)
  assert.equal(dirtyRemove.json().data.ok, false)
  assert.equal(dirtyRemove.json().data.state, 'failed')
  assert.equal(dirtyRemove.json().data.removed, false)
  assert.notEqual(dirtyRemove.json().data.exitCode, 0)
  assert.match(dirtyRemove.json().data.stderr, /modified|untracked|force|fatal/i)
  assert.ok(fs.existsSync(localWorktree), 'dirty worktree must not be deleted')
  const removeFailedRecord = records().at(-1)!
  assert.equal(removeFailedRecord.argv.at(-1), buildRemoteWorkspaceScript('git-worktree-remove'))
  assert.ok(!removeFailedRecord.argv.join(' ').includes('--force'))

  // Removing a plain directory (not a registered worktree) fails with real git output.
  const plainDir = path.join(repoDir, 'plain-dir')
  fs.mkdirSync(plainDir)
  const plainRemove = await write(app, 'DELETE', `${gitBase}/worktrees`, { path: 'plain-dir', confirm: true })
  assert.equal(plainRemove.statusCode, 200, plainRemove.body)
  assert.equal(plainRemove.json().data.ok, false)
  assert.equal(plainRemove.json().data.removed, false)
  assert.ok(fs.existsSync(plainDir))

  // Clean worktree removes successfully and disappears from the worktree list.
  fs.unlinkSync(path.join(localWorktree, 'dirty.txt'))
  const removed = await write(app, 'DELETE', `${gitBase}/worktrees`, { path: 'worktrees/feat', confirm: true })
  assert.equal(removed.statusCode, 200, removed.body)
  assert.equal(removed.json().data.ok, true)
  assert.equal(removed.json().data.removed, true)
  assert.equal(removed.json().data.exitCode, 0)
  assert.equal(fs.existsSync(localWorktree), false)
  const finalWorktrees = await read(app, `${gitBase}/worktrees`)
  assert.equal(finalWorktrees.json().data.items.length, 1)

  // Symlink escape for worktree path is rejected remotely.
  const outsideWorktree = path.join(env.root, 'outside-worktree')
  fs.mkdirSync(outsideWorktree, { recursive: true })
  let symlinkReady = false
  try {
    fs.symlinkSync(outsideWorktree, path.join(repoDir, 'worktrees', 'link-out'), process.platform === 'win32' ? 'junction' : 'dir')
    symlinkReady = true
  } catch {
    symlinkReady = false
  }
  if (symlinkReady) {
    const escapedAdd = await write(app, 'POST', `${gitBase}/worktrees`, {
      path: 'worktrees/link-out/new-tree',
      mode: 'detached',
    })
    assert.equal(escapedAdd.statusCode, 403, escapedAdd.body)
    assert.equal(escapedAdd.json().error.code, 'PATH_NOT_ALLOWED')
  }

  // Non-git directory returns real git failure output instead of fabricated success.
  const nonGitDir = path.join(remoteRoot, 'srv', 'not-a-repo')
  fs.mkdirSync(nonGitDir, { recursive: true })
  const nonGit = await read(app, `${gitBase}/status?root=${encodeURIComponent('/srv/not-a-repo')}`)
  assert.equal(nonGit.statusCode, 200, nonGit.body)
  assert.equal(nonGit.json().data.ok, false)
  assert.notEqual(nonGit.json().data.exitCode, 0)
  assert.match(nonGit.json().data.stderr, /not a git repository/i)

  // Sanitized workspace failures do not leak private key blocks.
  setMode('fail-workspace-key')
  const sanitizedGit = await read(app, `${gitBase}/status`)
  assert.equal(sanitizedGit.statusCode, 200, sanitizedGit.body)
  assert.equal(sanitizedGit.json().data.ok, false)
  assert.ok(!sanitizedGit.body.includes('WSECRETKEYBASE64'))
  assert.ok(!sanitizedGit.body.includes('BEGIN OPENSSH PRIVATE KEY'))
  assert.match(sanitizedGit.json().data.stderr, /redacted-private-key/)
  setMode('ok')
})
