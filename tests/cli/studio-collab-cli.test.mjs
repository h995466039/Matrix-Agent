import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { spawn } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import { parseArgv } from '../../cli/args.mjs'
import { parseJson, startMockServer } from './helpers.mjs'

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..')
const binPath = path.join(repoRoot, 'bin', 'matrix.mjs')

function cleanEnv(extra = {}) {
  const env = { ...process.env }
  for (const key of [
    'MATRIX_API_TOKEN',
    'RELAY_AUTH_TOKEN',
    'MATRIX_API_BASE',
    'MATRIX_AGENT_SESSION_ID',
    'MATRIX_AGENT_TOKEN',
    'MATRIX_STUDIO_URL',
    'MATRIX_COLLAB_RUN_ID',
    'MATRIX_BROWSER_ID',
  ]) {
    delete env[key]
  }
  env.MATRIX_CLI_POLL_MS = '20'
  Object.assign(env, extra)
  return env
}

function runCli(args, options = {}) {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [binPath, ...args], {
      cwd: options.cwd ?? repoRoot,
      env: cleanEnv(options.env),
      stdio: ['pipe', 'pipe', 'pipe'],
    })
    let stdout = ''
    let stderr = ''
    child.stdout.setEncoding('utf8')
    child.stderr.setEncoding('utf8')
    child.stdout.on('data', (chunk) => {
      stdout += chunk
    })
    child.stderr.on('data', (chunk) => {
      stderr += chunk
    })
    const timer = setTimeout(() => {
      child.kill()
      reject(new Error(`CLI 超时未退出: ${args.join(' ')}`))
    }, 15_000)
    child.on('error', (error) => {
      clearTimeout(timer)
      reject(error)
    })
    child.on('close', (code, signal) => {
      clearTimeout(timer)
      resolve({ code, signal, stdout, stderr })
    })
    child.stdin.end()
  })
}

function requestSince(mock, start) {
  return mock.requests.slice(start)
}

function assertNoSecrets(result, secrets) {
  for (const secret of secrets) {
    assert.ok(!result.stdout.includes(secret), `stdout 泄露敏感值: ${secret}`)
    assert.ok(!result.stderr.includes(secret), `stderr 泄露敏感值: ${secret}`)
  }
}

function assertWriteIdempotency(mock) {
  const keys = []
  for (const request of mock.requests) {
    if (['POST', 'PATCH', 'DELETE', 'PUT'].includes(request.method)) {
      const key = request.headers['idempotency-key']
      assert.ok(
        typeof key === 'string' && key.length > 0,
        `${request.method} ${request.path} 缺少 Idempotency-Key`,
      )
      keys.push(key)
    } else {
      assert.equal(
        request.headers['idempotency-key'],
        undefined,
        `GET ${request.path} 不应携带 Idempotency-Key`,
      )
    }
  }
  assert.equal(new Set(keys).size, keys.length, '每个写请求都应生成新的 Idempotency-Key')
}

test('new CLI flags parse with boolean/optional-value semantics and help covers new command groups', async () => {
  const parsed = parseArgv([
    'collab',
    'send',
    '--to',
    '@coordinator',
    '--kind',
    'ask',
    '--body',
    'hi',
    '--wait',
    '--no-deliver',
    '--unread',
    '--new',
    '--json',
  ])
  assert.deepEqual(parsed.positionals, ['collab', 'send'])
  assert.deepEqual(parsed.flags.get('--wait'), ['true'])
  assert.deepEqual(parsed.flags.get('--no-deliver'), ['true'])
  assert.deepEqual(parsed.flags.get('--unread'), ['true'])
  assert.deepEqual(parsed.flags.get('--new'), ['true'])

  const inboxWait = parseArgv(['collab', 'inbox', '--wait', '5', '--unread'])
  assert.deepEqual(inboxWait.positionals, ['collab', 'inbox'])
  assert.deepEqual(inboxWait.flags.get('--wait'), ['5'])
  assert.equal(parseArgv(['collab', 'inbox', '--wait=2.5']).flags.get('--wait')[0], '2.5')

  const expectedValueFlags = {
    '--agent': 'codex',
    '--project': 'PRJ-1',
    '--space': 'SPC-1',
    '--worktree': '/wt',
    '--worktree-mode': 'new',
    '--mode': 'chat',
    '--model': 'm',
    '--effort': 'high',
    '--prompt': 'go',
    '--title': 't',
    '--profile': 'PRF-1',
    '--label': 'L',
    '--home-mode': 'isolated',
    '--home-path': '/home/x',
    '--env-refs': 'A,B',
    '--credential-ref': 'C',
    '--client-id': 'c1',
    '--timing': 'steer',
    '--until': 'idle',
    '--run': 'RUN-1',
    '--goal': 'g',
    '--coordinator': 'codex',
    '--to': '@coordinator',
    '--task': 'CT-1',
    '--reply-to': 'MSG-1',
    '--description': 'd',
    '--parent': 'CT-0',
    '--priority': '2',
    '--labels': 'a,b',
    '--assignee': 'AGS-1',
    '--since': '7d',
    '--filter': 'x',
    '--after': '3',
    '--browser': 'BRW-1',
    '--tab': 'TAB-1',
    '--ref': '@e1',
    '--selector': 'button',
    '--value': 'v',
    '--x': '10',
    '--y': '20',
    '--url': 'https://example.com',
    '--expression': '1+1',
    '--out': 'shot.png',
    '--depth': '5',
    '--max-nodes': '100',
    '--branch': 'b',
    '--base-ref': 'main',
    '--resolution': 'ok',
    '--note': 'n',
    '--options': 'a,b',
    '--state': 'open',
    '--limit': '10',
    '--kind': 'ask',
  }
  const argv = ['testcmd']
  for (const [flag, value] of Object.entries(expectedValueFlags)) argv.push(flag, value)
  for (const flag of [
    '--wait',
    '--no-deliver',
    '--unread',
    '--new',
    '--force',
    '--refresh',
    '--include-disabled',
    '--include-archived',
    '--default',
    '--dedicated-worktree',
    '--needs-attention',
    '--await-promise',
  ]) {
    argv.push(flag)
  }
  argv.push('--json')
  const all = parseArgv(argv)
  for (const [flag, value] of Object.entries(expectedValueFlags)) {
    assert.deepEqual(all.flags.get(flag), [value], `${flag} 应解析为值选项`)
  }
  for (const flag of [
    '--wait',
    '--no-deliver',
    '--unread',
    '--new',
    '--force',
    '--refresh',
    '--include-disabled',
    '--include-archived',
    '--default',
    '--dedicated-worktree',
    '--needs-attention',
    '--await-promise',
  ]) {
    assert.deepEqual(all.flags.get(flag), ['true'], `${flag} 应解析为布尔选项`)
  }
  assert.throws(() => parseArgv(['agents', 'list', '--unknown-flag', 'x']), /未知选项/)

  const help = await runCli(['--help'])
  assert.equal(help.code, 0, help.stderr)
  assert.match(help.stdout, /agents installed\|models/)
  assert.match(help.stdout, /fleet \[--since 7d\]/)
  assert.match(help.stdout, /collab run\|send/)
  assert.match(help.stdout, /browser tabs\|snapshot/)
  assert.match(help.stdout, /MATRIX_AGENT_TOKEN/)
  const agentsHelp = await runCli(['agents', '--help'])
  assert.equal(agentsHelp.code, 0, agentsHelp.stderr)
  assert.match(agentsHelp.stdout, /agents launch/)
  assert.match(agentsHelp.stdout, /Idempotency-Key/)
  const collabHelp = await runCli(['collab', '--help'])
  assert.equal(collabHelp.code, 0, collabHelp.stderr)
  assert.match(collabHelp.stdout, /agent-control/)
  assert.match(collabHelp.stdout, /run use/)
  const browserHelp = await runCli(['browser', '--help'])
  assert.equal(browserHelp.code, 0, browserHelp.stderr)
  assert.match(browserHelp.stdout, /screenshot/)
  assert.match(browserHelp.stdout, /--browser/)
})

test('agents commands map to agent-management routes, wait for idle/exit, and use fresh idempotency keys', async (t) => {
  const token = 'agents-operator-secret'
  const pollStates = {
    'AGS-WAIT': ['running', 'idle'],
    'AGS-WAIT-IDLE': ['running', 'idle'],
    'AGS-EXIT': ['running', 'exited'],
    'AGS-WAIT-FOREVER': ['running'],
    'AGS-ENDED': ['stopped'],
  }
  const pollIndex = new Map()
  const nextState = (id) => {
    const list = pollStates[id]
    if (!list) return 'idle'
    const index = pollIndex.get(id) ?? 0
    pollIndex.set(id, index + 1)
    return list[Math.min(index, list.length - 1)]
  }
  const mock = await startMockServer((request) => {
    const url = request.path
    if (request.method === 'GET' && url === '/api/v1/studio/agent-runtimes') {
      return {
        data: {
          refreshedAt: '2026-12-25T00:00:00.000Z',
          items: [
            {
              agentId: 'codex',
              displayName: 'Codex',
              installed: true,
              version: '1.2.3',
              authState: 'ready',
              source: 'builtin',
              executablePath: 'C:\\Program Files\\codex\\codex.exe',
            },
          ],
        },
      }
    }
    if (request.method === 'GET' && url === '/api/v1/studio/agent-runtimes/codex/models') {
      return {
        data: {
          agentId: 'codex',
          models: [{ id: 'gpt-6', label: 'GPT-6' }],
          defaultModel: 'gpt-6',
        },
      }
    }
    if (request.method === 'GET' && url === '/api/v1/studio/agent-profiles') {
      return {
        data: {
          items: [
            {
              id: 'PRF-1',
              agentId: 'codex',
              label: 'Default',
              homeMode: 'default',
              isDefault: true,
              envRefs: ['OPENAI_API_KEY'],
            },
          ],
        },
      }
    }
    if (request.method === 'POST' && url === '/api/v1/studio/agent-profiles') {
      return {
        status: 201,
        data: { profile: { id: 'PRF-2', ...request.body } },
      }
    }
    if (request.method === 'PATCH' && url === '/api/v1/studio/agent-profiles/PRF-2') {
      return { data: { profile: { id: 'PRF-2', isDefault: true, ...request.body } } }
    }
    if (request.method === 'DELETE' && url === '/api/v1/studio/agent-profiles/PRF-2') {
      return { data: { deleted: true, id: 'PRF-2' } }
    }
    if (request.method === 'GET' && url === '/api/v1/studio/agent-sessions') {
      return {
        data: {
          items: [
            {
              id: 'AGS-1',
              agentId: 'codex',
              mode: 'chat',
              state: 'running',
              title: 'Fix',
              worktreePath: '/Users/alice/secret/wt',
              updatedAt: '2026-12-25T00:00:00.000Z',
            },
          ],
          nextCursor: 'next-1',
        },
      }
    }
    if (request.method === 'POST' && url === '/api/v1/studio/agent-sessions') {
      return {
        status: 201,
        data: {
          session: {
            id: 'AGS-NEW',
            agentId: request.body.agentId,
            mode: request.body.mode,
            state: 'starting',
            title: request.body.title,
            worktreePath: '/Users/alice/secret/agent-wt',
            worktreeId: 'WT-9',
          },
          worktreeCreated: true,
        },
      }
    }
    if (request.method === 'GET' && url === '/api/v1/studio/agent-sessions/search') {
      return {
        data: {
          items: [{ id: 'AGS-1', agentId: 'codex', mode: 'chat', state: 'idle', title: 'Fix' }],
          nextCursor: null,
        },
      }
    }
    const eventsMatch = /^\/api\/v1\/studio\/agent-sessions\/([^/]+)\/events$/.exec(url)
    if (request.method === 'GET' && eventsMatch) {
      return {
        data: {
          items: [
            {
              seq: 5,
              kind: 'message',
              role: 'assistant',
              payload: { text: 'Done' },
              createdAt: '2026-12-25T00:00:05.000Z',
            },
          ],
          nextAfter: 5,
          hasMore: false,
        },
      }
    }
    const messagesMatch = /^\/api\/v1\/studio\/agent-sessions\/([^/]+)\/messages$/.exec(url)
    if (request.method === 'POST' && messagesMatch) {
      const sid = messagesMatch[1]
      return {
        status: 201,
        data: {
          message: {
            id: 'MSG-1',
            sessionId: sid,
            clientRequestId: request.body.clientId,
            direction: 'in',
            body: request.body.body,
            state: 'delivered',
          },
          state: 'delivered',
          sessionState: sid === 'AGS-WAIT' ? 'running' : 'idle',
          idempotentReplay: false,
        },
      }
    }
    const actionsMatch = /^\/api\/v1\/studio\/agent-sessions\/([^/]+)\/actions$/.exec(url)
    if (request.method === 'POST' && actionsMatch) {
      return {
        data: {
          session: { id: actionsMatch[1], state: 'stopped' },
          action: request.body.action,
          applied: true,
        },
      }
    }
    const sessionMatch = /^\/api\/v1\/studio\/agent-sessions\/([^/]+)$/.exec(url)
    if (sessionMatch) {
      const sid = sessionMatch[1]
      if (request.method === 'DELETE') {
        return { data: { session: { id: sid, state: 'stopped' }, closed: true } }
      }
      if (request.method === 'GET') {
        const state = nextState(sid)
        return {
          data: {
            session: {
              id: sid,
              agentId: 'codex',
              mode: 'chat',
              state,
              title: 'Fix',
              worktreePath: '/Users/alice/secret/wt',
              model: 'gpt-6',
              effort: 'high',
              pid: 1234,
              ...(state === 'exited' ? { exitCode: 0 } : {}),
            },
          },
        }
      }
    }
    return { status: 404, error: { code: 'RESOURCE_NOT_FOUND', message: `not found: ${url}` } }
  })
  t.after(() => mock.close())
  const env = { MATRIX_API_TOKEN: token, MATRIX_API_BASE: mock.url }
  const outputs = []
  const run = async (args) => {
    const result = await runCli(args, { env })
    outputs.push(result)
    assertNoSecrets(result, [token])
    return result
  }

  let before = mock.requests.length
  const installed = await run(['agents', 'installed', '--refresh', '--include-disabled', '--json'])
  assert.equal(installed.code, 0, installed.stderr)
  assert.equal(mock.requests.at(-1).path, '/api/v1/studio/agent-runtimes')
  assert.deepEqual(mock.requests.at(-1).query, { refresh: '1', includeDisabled: '1' })
  assert.equal(mock.requests.at(-1).headers.authorization, `Bearer ${token}`)
  assert.equal(parseJson(installed.stdout).data.items[0].agentId, 'codex')
  const installedHuman = await run(['agents', 'installed'])
  assert.equal(installedHuman.code, 0, installedHuman.stderr)
  assert.match(installedHuman.stdout, /Codex/)
  assert.match(installedHuman.stdout, /刷新时间/)

  before = mock.requests.length
  const models = await run(['agents', 'models', '--agent', 'codex', '--json'])
  assert.equal(models.code, 0, models.stderr)
  assert.equal(mock.requests.at(-1).path, '/api/v1/studio/agent-runtimes/codex/models')
  assert.equal(parseJson(models.stdout).data.models[0].id, 'gpt-6')
  assert.equal(parseJson(models.stdout).data.defaultModel, 'gpt-6')

  before = mock.requests.length
  const profilesList = await run(['agents', 'profiles', 'list', '--agent', 'codex', '--json'])
  assert.equal(profilesList.code, 0, profilesList.stderr)
  assert.equal(mock.requests.at(-1).path, '/api/v1/studio/agent-profiles')
  assert.deepEqual(mock.requests.at(-1).query, { agentId: 'codex' })
  const createReqStart = mock.requests.length
  const profilesCreate = await run([
    'agents',
    'profiles',
    'create',
    '--agent',
    'codex',
    '--label',
    'Work',
    '--home-mode',
    'isolated',
    '--home-path',
    '/home/u',
    '--env-refs',
    'A,B',
    '--credential-ref',
    'cred',
    '--default',
    '--json',
  ])
  assert.equal(profilesCreate.code, 0, profilesCreate.stderr)
  const createReq = requestSince(mock, createReqStart).at(-1)
  assert.equal(createReq.method, 'POST')
  assert.equal(createReq.path, '/api/v1/studio/agent-profiles')
  assert.deepEqual(createReq.body, {
    agentId: 'codex',
    label: 'Work',
    homeMode: 'isolated',
    homePath: '/home/u',
    envRefs: ['A', 'B'],
    credentialRef: 'cred',
    isDefault: true,
  })
  assert.equal(parseJson(profilesCreate.stdout).data.profile.id, 'PRF-2')
  before = mock.requests.length
  const setDefault = await run(['agents', 'profiles', 'set-default', 'PRF-2', '--json'])
  assert.equal(setDefault.code, 0, setDefault.stderr)
  const patchReq = requestSince(mock, before).at(-1)
  assert.equal(patchReq.method, 'PATCH')
  assert.equal(patchReq.path, '/api/v1/studio/agent-profiles/PRF-2')
  assert.deepEqual(patchReq.body, { isDefault: true })
  before = mock.requests.length
  const rm = await run(['agents', 'profiles', 'rm', 'PRF-2', '--json'])
  assert.equal(rm.code, 0, rm.stderr)
  const deleteReq = requestSince(mock, before).at(-1)
  assert.equal(deleteReq.method, 'DELETE')
  assert.equal(deleteReq.path, '/api/v1/studio/agent-profiles/PRF-2')
  assert.equal(parseJson(rm.stdout).data.deleted, true)

  before = mock.requests.length
  const launch = await run([
    'agents',
    'launch',
    '--agent',
    'codex',
    '--project',
    'PRJ-1',
    '--space',
    'SPC-1',
    '--mode',
    'chat',
    '--model',
    'gpt-6',
    '--effort',
    'high',
    '--prompt',
    'go',
    '--title',
    'Fix',
    '--profile',
    'PRF-1',
    '--worktree-mode',
    'new',
    '--dedicated-worktree',
    '--json',
  ])
  assert.equal(launch.code, 0, launch.stderr)
  const launchReq = requestSince(mock, before).at(-1)
  assert.equal(launchReq.method, 'POST')
  assert.equal(launchReq.path, '/api/v1/studio/agent-sessions')
  assert.deepEqual(launchReq.body, {
    agentId: 'codex',
    mode: 'chat',
    projectId: 'PRJ-1',
    spaceId: 'SPC-1',
    worktreeMode: 'new',
    profileId: 'PRF-1',
    model: 'gpt-6',
    effort: 'high',
    title: 'Fix',
    prompt: 'go',
    dedicatedWorktree: true,
  })
  const launchData = parseJson(launch.stdout).data
  assert.equal(launchData.sessionId, 'AGS-NEW')
  assert.equal(launchData.state, 'starting')
  assert.equal(launchData.agentId, 'codex')
  assert.equal(launchData.mode, 'chat')
  assert.equal(launchData.worktreeCreated, true)
  assert.ok(launchData.worktreePath.endsWith('agent-wt'))
  assert.ok(!launchData.worktreePath.includes('/Users/alice'))
  assert.equal(launchData.session.id, 'AGS-NEW')

  before = mock.requests.length
  const list = await run(['agents', 'list', '--space', 'SPC-1', '--state', 'running', '--json'])
  assert.equal(list.code, 0, list.stderr)
  assert.deepEqual(mock.requests.at(-1).query, { spaceId: 'SPC-1', state: 'running' })
  assert.equal(parseJson(list.stdout).data.items[0].id, 'AGS-1')
  assert.equal(parseJson(list.stdout).data.nextCursor, 'next-1')
  assert.ok(!list.stdout.includes('/Users/alice'))

  const show = await run(['agents', 'show', 'AGS-1', '--json'])
  assert.equal(show.code, 0, show.stderr)
  assert.equal(parseJson(show.stdout).data.session.id, 'AGS-1')
  assert.ok(!show.stdout.includes('/Users/alice'))

  before = mock.requests.length
  const read = await run(['agents', 'read', 'AGS-1', '--after', '3', '--limit', '10', '--json'])
  assert.equal(read.code, 0, read.stderr)
  const readReq = requestSince(mock, before).at(-1)
  assert.equal(readReq.path, '/api/v1/studio/agent-sessions/AGS-1/events')
  assert.deepEqual(readReq.query, { after: '3', limit: '10' })
  assert.equal(parseJson(read.stdout).data.items[0].seq, 5)

  before = mock.requests.length
  const send = await run([
    'agents',
    'send',
    'AGS-1',
    '--body',
    'hi',
    '--client-id',
    'c-1',
    '--json',
  ])
  assert.equal(send.code, 0, send.stderr)
  const sendReq = requestSince(mock, before).at(-1)
  assert.equal(sendReq.method, 'POST')
  assert.equal(sendReq.path, '/api/v1/studio/agent-sessions/AGS-1/messages')
  assert.deepEqual(sendReq.body, { clientId: 'c-1', body: 'hi' })
  assert.equal(parseJson(send.stdout).data.message.id, 'MSG-1')

  before = mock.requests.length
  const sendWait = await run([
    'agents',
    'send',
    'AGS-WAIT',
    '--body',
    'go',
    '--wait',
    '--timeout',
    '2000',
    '--json',
  ])
  assert.equal(sendWait.code, 0, sendWait.stderr)
  const waitRequests = requestSince(mock, before)
  assert.equal(waitRequests[0].method, 'POST')
  assert.ok(waitRequests.slice(1).some((req) => req.method === 'GET' && req.path.endsWith('/agent-sessions/AGS-WAIT')))
  const sendWaitData = parseJson(sendWait.stdout).data
  assert.equal(sendWaitData.applied, true)
  assert.equal(sendWaitData.sessionState, 'idle')

  const waitIdle = await run([
    'agents',
    'wait',
    'AGS-WAIT-IDLE',
    '--until',
    'idle',
    '--timeout',
    '2000',
    '--json',
  ])
  assert.equal(waitIdle.code, 0, waitIdle.stderr)
  assert.equal(parseJson(waitIdle.stdout).data.state, 'idle')
  assert.equal(parseJson(waitIdle.stdout).data.until, 'idle')

  const waitExit = await run([
    'agents',
    'wait',
    'AGS-EXIT',
    '--until',
    'exit',
    '--timeout',
    '2000',
    '--json',
  ])
  assert.equal(waitExit.code, 0, waitExit.stderr)
  const waitExitData = parseJson(waitExit.stdout).data
  assert.equal(waitExitData.state, 'exited')
  assert.equal(waitExitData.exitCode, 0)

  const waitTimeout = await run([
    'agents',
    'wait',
    'AGS-WAIT-FOREVER',
    '--until',
    'idle',
    '--timeout',
    '60',
    '--json',
  ])
  assert.equal(waitTimeout.code, 1)
  const timeoutErr = parseJson(waitTimeout.stderr)
  assert.equal(timeoutErr.ok, false)
  assert.equal(timeoutErr.error.code, 'WAIT_TIMEOUT')
  assert.equal(timeoutErr.error.details.timedOut, true)

  const waitEnded = await run([
    'agents',
    'wait',
    'AGS-ENDED',
    '--until',
    'idle',
    '--timeout',
    '2000',
    '--json',
  ])
  assert.equal(waitEnded.code, 1)
  assert.equal(parseJson(waitEnded.stderr).error.code, 'SESSION_ENDED')

  before = mock.requests.length
  const stop = await run(['agents', 'stop', 'AGS-1', '--json'])
  assert.equal(stop.code, 0, stop.stderr)
  const stopReq = requestSince(mock, before).at(-1)
  assert.equal(stopReq.path, '/api/v1/studio/agent-sessions/AGS-1/actions')
  assert.deepEqual(stopReq.body, { action: 'stop' })
  assert.equal(parseJson(stop.stdout).data.applied, true)

  before = mock.requests.length
  const close = await run(['agents', 'close', 'AGS-1', '--json'])
  assert.equal(close.code, 0, close.stderr)
  const closeReq = requestSince(mock, before).at(-1)
  assert.equal(closeReq.method, 'DELETE')
  assert.equal(closeReq.path, '/api/v1/studio/agent-sessions/AGS-1')
  assert.equal(parseJson(close.stdout).data.closed, true)

  before = mock.requests.length
  const search = await run(['agents', 'search', 'Fix', '--json'])
  assert.equal(search.code, 0, search.stderr)
  assert.deepEqual(mock.requests.at(-1).query, { q: 'Fix' })
  assert.equal(parseJson(search.stdout).data.items[0].id, 'AGS-1')

  assertWriteIdempotency(mock)
  for (const request of mock.requests) {
    assert.equal(request.headers.authorization, `Bearer ${token}`)
  }
  assert.ok(outputs.length > 10)
})

test('agent session mode routes collab/browser to agent-control with MATRIX_AGENT_TOKEN and never exposes operator tokens', async (t) => {
  const agentToken = 'agent-session-token-secret'
  const operatorToken = 'operator-token-should-not-be-used'
  const relayToken = 'relay-token-should-not-be-used'
  const mock = await startMockServer((request) => {
    const url = request.path
    if (request.method === 'GET' && url === '/api/v1/studio/agent-control/self') {
      return {
        data: {
          session: { id: 'AGS-9', agentId: 'codex', mode: 'chat', state: 'idle', spaceId: 'SPC-1' },
          workspaceId: 'SPC-1',
          runId: 'RUN-ENV',
          role: 'worker',
          scopes: ['self'],
          permissions: { canSend: true },
        },
      }
    }
    if (request.method === 'GET' && url === '/api/v1/studio/agent-control/collab/inbox') {
      return {
        data: {
          sessionId: 'AGS-9',
          runId: 'RUN-ENV',
          role: 'worker',
          run: { id: 'RUN-ENV', title: 'Fix Run', state: 'active' },
          messages: [
            {
              id: 'MSG-1',
              fromKind: 'operator',
              toKind: 'session',
              toSessionId: 'AGS-9',
              kind: 'ask',
              body: 'check',
              state: 'delivered',
            },
          ],
          tasks: [{ id: 'CT-1', title: 'T', state: 'todo' }],
          dispatches: [{ id: 'DSP-1', state: 'running', workerSessionId: 'AGS-9' }],
          gates: [{ id: 'GATE-1', state: 'open', title: 'Gate' }],
          cursor: '12',
          changed: true,
          serverTime: '2026-12-25T00:00:00.000Z',
        },
      }
    }
    if (request.method === 'POST' && url === '/api/v1/studio/agent-control/collab/messages') {
      return {
        status: 201,
        data: {
          message: {
            id: 'CMSG-1',
            kind: request.body.kind,
            body: request.body.body,
            state: 'delivered',
          },
        },
      }
    }
    if (
      request.method === 'POST' &&
      url === '/api/v1/studio/agent-control/collab/messages/MSG-1/reply'
    ) {
      return {
        status: 201,
        data: {
          message: { id: 'CMSG-2', kind: 'reply', body: request.body.body, state: 'delivered' },
        },
      }
    }
    if (request.method === 'GET' && url === '/api/v1/studio/agent-control/collab/tasks') {
      return { data: { items: [{ id: 'CT-1', title: 'T', state: 'in_progress' }] } }
    }
    if (
      request.method === 'GET' &&
      url === '/api/v1/studio/agent-control/collab/workers/AGS-9/read'
    ) {
      // A worker may read its own output, but the mock simulates a forbidden target.
      return {
        status: 403,
        error: { code: 'FORBIDDEN', message: 'Worker cannot read this output' },
      }
    }
    if (request.method === 'POST' && url === '/api/v1/studio/agent-control/collab/tasks') {
      return {
        status: 201,
        data: { task: { id: 'CT-NEW', title: request.body.title, state: 'todo' } },
      }
    }
    if (request.method === 'PATCH' && url === '/api/v1/studio/agent-control/collab/tasks/CT-1') {
      return {
        data: { task: { id: 'CT-1', state: request.body.state, description: request.body.description } },
      }
    }
    if (request.method === 'POST' && url === '/api/v1/studio/agent-control/collab/dispatches') {
      return {
        status: 201,
        data: {
          dispatch: { id: 'DSP-NEW', mode: request.body.mode, state: 'starting', taskId: request.body.taskId },
        },
      }
    }
    if (request.method === 'POST' && url === '/api/v1/studio/agent-control/collab/gates') {
      return {
        status: 201,
        data: { gate: { id: 'GATE-NEW', title: request.body.title, state: 'open' } },
      }
    }
    if (
      request.method === 'POST' &&
      url === '/api/v1/studio/agent-control/collab/gates/GATE-1/resolve'
    ) {
      return {
        data: {
          gate: { id: 'GATE-1', state: 'resolved', resolution: request.body.resolution },
        },
      }
    }
    if (request.method === 'GET' && url === '/api/v1/studio/collab/runs/RUN-ENV') {
      return {
        data: {
          run: { id: 'RUN-ENV', title: 'Fix Run', state: 'active', coordinatorSessionId: 'AGS-C' },
          participants: [{ sessionId: 'AGS-C', role: 'coordinator' }],
          tasks: [{ id: 'CT-1', title: 'T', state: 'todo', version: 1 }],
          dispatches: [],
          gates: [],
          openGates: [],
          unreadCount: 1,
        },
      }
    }
    if (request.method === 'GET' && url === '/api/v1/studio/collab/runs/RUN-ENV/messages') {
      return {
        data: {
          items: [
            {
              id: 'CMSG-9',
              fromKind: 'operator',
              toKind: 'broadcast',
              kind: 'info',
              body: 'hi',
              state: 'delivered',
            },
          ],
          nextCursor: '9',
        },
      }
    }
    return { status: 404, error: { code: 'RESOURCE_NOT_FOUND', message: `not found: ${url}` } }
  })
  t.after(() => mock.close())
  const agentEnv = {
    MATRIX_AGENT_SESSION_ID: 'AGS-9',
    MATRIX_AGENT_TOKEN: agentToken,
    MATRIX_STUDIO_URL: mock.url,
    MATRIX_API_TOKEN: operatorToken,
    RELAY_AUTH_TOKEN: relayToken,
    MATRIX_COLLAB_RUN_ID: 'RUN-ENV',
  }
  const outputs = []
  const run = async (args, env = agentEnv) => {
    const result = await runCli(args, { env })
    outputs.push(result)
    assertNoSecrets(result, [agentToken, operatorToken, relayToken])
    return result
  }

  let before = mock.requests.length
  const inbox = await run(['collab', 'inbox', '--unread', '--after', '4', '--wait', '2', '--json'])
  assert.equal(inbox.code, 0, inbox.stderr)
  const inboxReqs = requestSince(mock, before)
  assert.equal(inboxReqs.length, 1)
  assert.equal(inboxReqs[0].method, 'GET')
  assert.equal(inboxReqs[0].path, '/api/v1/studio/agent-control/collab/inbox')
  assert.deepEqual(inboxReqs[0].query, { after: '4', unread: '1', wait: '2' })
  assert.equal(inboxReqs[0].headers.authorization, `Bearer ${agentToken}`)
  const inboxData = parseJson(inbox.stdout).data
  assert.equal(inboxData.mode, 'agent')
  assert.equal(inboxData.runId, 'RUN-ENV')
  assert.equal(inboxData.messages.length, 1)

  before = mock.requests.length
  const send = await run([
    'collab',
    'send',
    '--to',
    '@coordinator',
    '--kind',
    'ask',
    '--body',
    'need input',
    '--client-id',
    'c9',
    '--json',
  ])
  assert.equal(send.code, 0, send.stderr)
  const sendReq = requestSince(mock, before).at(-1)
  assert.equal(sendReq.method, 'POST')
  assert.equal(sendReq.path, '/api/v1/studio/agent-control/collab/messages')
  assert.deepEqual(sendReq.body, {
    to: '@coordinator',
    kind: 'ask',
    body: 'need input',
    clientId: 'c9',
  })
  assert.equal(sendReq.headers.authorization, `Bearer ${agentToken}`)
  assert.equal(parseJson(send.stdout).data.message.id, 'CMSG-1')

  before = mock.requests.length
  const noDeliver = await run([
    'collab',
    'send',
    '--to',
    '@broadcast',
    '--kind',
    'info',
    '--body',
    'x',
    '--no-deliver',
    '--json',
  ])
  assert.equal(noDeliver.code, 2)
  assert.equal(parseJson(noDeliver.stderr).error.code, 'USAGE')
  assert.equal(mock.requests.length, before)

  before = mock.requests.length
  const current = await run(['collab', 'run', 'current', '--json'])
  assert.equal(current.code, 0, current.stderr)
  const currentReqs = requestSince(mock, before)
  assert.ok(currentReqs.every((req) => req.path.startsWith('/api/v1/studio/agent-control/')))
  assert.deepEqual(
    currentReqs.map((req) => req.path),
    ['/api/v1/studio/agent-control/self', '/api/v1/studio/agent-control/collab/inbox'],
  )
  const currentData = parseJson(current.stdout).data
  assert.equal(currentData.mode, 'agent')
  assert.equal(currentData.sessionId, 'AGS-9')
  assert.equal(currentData.runId, 'RUN-ENV')
  assert.equal(currentData.role, 'worker')
  assert.equal(currentData.run.id, 'RUN-ENV')

  before = mock.requests.length
  const check = await run(['collab', 'check', '--json'])
  assert.equal(check.code, 0, check.stderr)
  assert.ok(
    requestSince(mock, before).every((req) => req.path.startsWith('/api/v1/studio/agent-control/')),
  )
  const checkData = parseJson(check.stdout).data
  assert.equal(checkData.mode, 'agent')
  assert.equal(checkData.sessionId, 'AGS-9')
  assert.equal(checkData.runId, 'RUN-ENV')
  assert.equal(checkData.role, 'worker')
  assert.equal(checkData.inbox.messages.length, 1)

  before = mock.requests.length
  const reply = await run(['collab', 'reply', 'MSG-1', '--body', 'done', '--client-id', 'r1', '--json'])
  assert.equal(reply.code, 0, reply.stderr)
  const replyReq = requestSince(mock, before).at(-1)
  assert.equal(replyReq.path, '/api/v1/studio/agent-control/collab/messages/MSG-1/reply')
  assert.deepEqual(replyReq.body, { body: 'done', clientId: 'r1' })
  assert.equal(parseJson(reply.stdout).data.message.id, 'CMSG-2')

  before = mock.requests.length
  const taskCreate = await run([
    'collab',
    'task',
    'create',
    '--title',
    'New task',
    '--description',
    'desc',
    '--priority',
    '3',
    '--labels',
    'a,b',
    '--json',
  ])
  assert.equal(taskCreate.code, 0, taskCreate.stderr)
  const taskCreateReq = requestSince(mock, before).at(-1)
  assert.equal(taskCreateReq.path, '/api/v1/studio/agent-control/collab/tasks')
  assert.deepEqual(taskCreateReq.body, {
    title: 'New task',
    description: 'desc',
    priority: 3,
    labels: ['a', 'b'],
  })
  assert.equal(parseJson(taskCreate.stdout).data.task.id, 'CT-NEW')

  before = mock.requests.length
  const taskList = await run(['collab', 'task', 'list', '--state', 'in_progress', '--json'])
  assert.equal(taskList.code, 0, taskList.stderr)
  const taskListReq = requestSince(mock, before).at(-1)
  assert.equal(taskListReq.path, '/api/v1/studio/agent-control/collab/tasks')
  assert.deepEqual(taskListReq.query, { state: 'in_progress' })
  assert.equal(parseJson(taskList.stdout).data.items[0].id, 'CT-1')

  before = mock.requests.length
  const taskUpdate = await run([
    'collab',
    'task',
    'update',
    'CT-1',
    '--state',
    'done',
    '--description',
    'finished',
    '--json',
  ])
  assert.equal(taskUpdate.code, 0, taskUpdate.stderr)
  const taskUpdateReq = requestSince(mock, before).at(-1)
  assert.equal(taskUpdateReq.method, 'PATCH')
  assert.equal(taskUpdateReq.path, '/api/v1/studio/agent-control/collab/tasks/CT-1')
  assert.deepEqual(taskUpdateReq.body, { state: 'done', description: 'finished' })
  assert.equal(parseJson(taskUpdate.stdout).data.task.state, 'done')

  before = mock.requests.length
  const dispatch = await run([
    'collab',
    'dispatch',
    'CT-1',
    '--new',
    '--agent',
    'claude',
    '--mode',
    'chat',
    '--prompt',
    'do it',
    '--json',
  ])
  assert.equal(dispatch.code, 0, dispatch.stderr)
  const dispatchReq = requestSince(mock, before).at(-1)
  assert.equal(dispatchReq.method, 'POST')
  assert.equal(dispatchReq.path, '/api/v1/studio/agent-control/collab/dispatches')
  assert.deepEqual(dispatchReq.body, {
    taskId: 'CT-1',
    mode: 'spawn',
    spawn: { agentId: 'claude', mode: 'chat' },
    prompt: 'do it',
  })
  assert.equal(parseJson(dispatch.stdout).data.dispatch.id, 'DSP-NEW')

  before = mock.requests.length
  const gateCreate = await run([
    'collab',
    'gate',
    'create',
    '--title',
    'Approve',
    '--options',
    'a,b',
    '--json',
  ])
  assert.equal(gateCreate.code, 0, gateCreate.stderr)
  const gateCreateReq = requestSince(mock, before).at(-1)
  assert.equal(gateCreateReq.path, '/api/v1/studio/agent-control/collab/gates')
  assert.deepEqual(gateCreateReq.body, { title: 'Approve', options: ['a', 'b'] })
  assert.equal(parseJson(gateCreate.stdout).data.gate.id, 'GATE-NEW')

  before = mock.requests.length
  const gateResolve = await run([
    'collab',
    'gate',
    'resolve',
    'GATE-1',
    '--resolution',
    'ok',
    '--note',
    'n',
    '--json',
  ])
  assert.equal(gateResolve.code, 0, gateResolve.stderr)
  const gateResolveReq = requestSince(mock, before).at(-1)
  assert.equal(gateResolveReq.path, '/api/v1/studio/agent-control/collab/gates/GATE-1/resolve')
  assert.deepEqual(gateResolveReq.body, { resolution: 'ok', note: 'n' })
  assert.equal(parseJson(gateResolve.stdout).data.gate.state, 'resolved')

  before = mock.requests.length
  const ask = await run(['collab', 'ask', '--body', 'question', '--json'])
  assert.equal(ask.code, 0, ask.stderr)
  const askReq = requestSince(mock, before).at(-1)
  assert.equal(askReq.path, '/api/v1/studio/agent-control/collab/messages')
  assert.equal(askReq.body.to, '@coordinator')
  assert.equal(askReq.body.kind, 'ask')
  assert.equal(askReq.body.body, 'question')
  assert.ok(typeof askReq.body.clientId === 'string' && askReq.body.clientId.length > 0)

  before = mock.requests.length
  const denied = await run(['collab', 'worker', 'read', 'AGS-9', '--json'])
  assert.equal(denied.code, 1)
  assert.equal(parseJson(denied.stderr).error.code, 'FORBIDDEN')
  const deniedReq = requestSince(mock, before).at(-1)
  assert.equal(deniedReq.path, '/api/v1/studio/agent-control/collab/workers/AGS-9/read')
  assert.equal(deniedReq.headers.authorization, `Bearer ${agentToken}`)

  for (const request of mock.requests) {
    assert.ok(
      request.path.startsWith('/api/v1/studio/agent-control/'),
      `agent 模式不应访问 operator 路由: ${request.path}`,
    )
    assert.equal(request.headers.authorization, `Bearer ${agentToken}`)
    assert.ok(!JSON.stringify(request.headers).includes(operatorToken))
    assert.ok(!JSON.stringify(request.headers).includes(relayToken))
  }
  assertWriteIdempotency(mock)

  // 显式 --token / --base-url 切回 operator 模式，即使仍存在 MATRIX_AGENT_* 环境变量。
  before = mock.requests.length
  const override = await run(
    [
      'collab',
      'inbox',
      '--run',
      'RUN-ENV',
      '--base-url',
      mock.url,
      '--token',
      operatorToken,
      '--json',
    ],
    agentEnv,
  )
  assert.equal(override.code, 0, override.stderr)
  const overrideReqs = requestSince(mock, before)
  assert.ok(overrideReqs.length >= 2)
  assert.ok(overrideReqs.every((req) => req.path.startsWith('/api/v1/studio/collab/')))
  assert.ok(overrideReqs.every((req) => req.headers.authorization === `Bearer ${operatorToken}`))
  const overrideData = parseJson(override.stdout).data
  assert.equal(overrideData.mode, 'operator')
  assert.equal(overrideData.runId, 'RUN-ENV')
  assert.equal(overrideData.messages[0].id, 'CMSG-9')
  assert.ok(outputs.length > 10)
})

test('operator collab commands map runs/messages/tasks/dispatch/worker/gate to REST routes', async (t) => {
  const token = 'collab-operator-secret'
  const pollStates = { 'AGS-2': ['running', 'idle'] }
  const pollIndex = new Map()
  const nextState = (id) => {
    const list = pollStates[id]
    if (!list) return 'idle'
    const index = pollIndex.get(id) ?? 0
    pollIndex.set(id, index + 1)
    return list[Math.min(index, list.length - 1)]
  }
  const detail = (id) => ({
    run: {
      id,
      title: id === 'RUN-1' ? 'Fix Run' : 'Env Run',
      state: 'active',
      coordinatorSessionId: 'AGS-C',
    },
    participants: [{ sessionId: 'AGS-C', role: 'coordinator' }],
    tasks: [
      {
        id: 'CT-1',
        runId: id,
        title: 'Task One',
        state: 'todo',
        priority: 2,
        assigneeSessionId: 'AGS-2',
        version: 1,
      },
    ],
    taskSummary: { todo: 1 },
    dispatches: [
      {
        id: 'DSP-1',
        runId: id,
        taskId: 'CT-1',
        mode: 'session',
        state: 'running',
        workerSessionId: 'AGS-2',
        recipientSessionId: 'AGS-2',
        fenceEpoch: 1,
      },
    ],
    gates: [{ id: 'GATE-1', title: 'Gate', state: 'open', taskId: 'CT-1' }],
    openGates: [{ id: 'GATE-1', title: 'Gate', state: 'open', taskId: 'CT-1' }],
    unreadCount: 2,
  })
  const mock = await startMockServer((request) => {
    const url = request.path
    const method = request.method
    if (method === 'POST' && url === '/api/v1/studio/collab/runs') {
      return {
        status: 201,
        data: {
          run: { id: 'RUN-NEW', spaceId: request.body.spaceId, title: request.body.title, state: 'open' },
          coordinatorSession: { id: 'AGS-C' },
        },
      }
    }
    if (method === 'GET' && url === '/api/v1/studio/collab/runs') {
      return {
        data: {
          items: [
            {
              id: 'RUN-ENV',
              title: 'Env Run',
              state: 'active',
              participantCount: 2,
              taskStats: { todo: 1, in_progress: 1 },
              activeWorkers: 1,
            },
          ],
          nextCursor: 'cur-1',
        },
      }
    }
    if (method === 'GET' && /^\/api\/v1\/studio\/collab\/runs\/[^/]+$/.test(url)) {
      const id = url.split('/').pop()
      return { data: detail(id) }
    }
    if (method === 'PATCH' && url === '/api/v1/studio/collab/runs/RUN-1') {
      return { data: { run: { id: 'RUN-1', title: 'Fix Run', state: request.body.state } } }
    }
    if (method === 'POST' && url === '/api/v1/studio/collab/runs/RUN-1/reset') {
      return {
        data: {
          run: { id: 'RUN-1', state: 'canceled' },
          canceledTasks: 1,
          canceledDispatches: 1,
        },
      }
    }
    if (method === 'POST' && url === '/api/v1/studio/collab/runs/RUN-1/messages') {
      const toSession =
        request.body.to?.kind === 'session' ? request.body.to.sessionId : null
      return {
        status: 201,
        data: {
          message: {
            id: request.body.to?.kind === 'coordinator' ? 'CMSG-COORD' : 'CMSG-OUT',
            kind: request.body.kind,
            body: request.body.body,
            state: 'delivered',
            toSessionId: toSession,
          },
          delivery: { state: 'delivered' },
        },
      }
    }
    if (method === 'GET' && url === '/api/v1/studio/collab/runs/RUN-1/messages') {
      return {
        data: {
          items: [
            {
              id: 'CMSG-PARENT',
              fromKind: 'session',
              fromSessionId: 'AGS-2',
              kind: 'ask',
              body: 'question',
              state: 'delivered',
            },
          ],
          nextCursor: null,
        },
      }
    }
    if (method === 'POST' && url === '/api/v1/studio/collab/tasks') {
      return {
        status: 201,
        data: {
          task: {
            id: 'CT-NEW',
            runId: request.body.runId,
            title: request.body.title,
            description: request.body.description,
            state: 'todo',
            priority: request.body.priority,
            labels: request.body.labels,
            assigneeSessionId: request.body.assigneeSessionId,
            version: 1,
          },
        },
      }
    }
    if (method === 'GET' && url === '/api/v1/studio/collab/runs/RUN-1/tasks') {
      return { data: { items: detail('RUN-1').tasks } }
    }
    if (method === 'GET' && url === '/api/v1/studio/collab/tasks/CT-1') {
      return { data: { task: detail('RUN-1').tasks[0] } }
    }
    if (method === 'GET' && url === '/api/v1/studio/collab/dispatches/DSP-1') {
      return {
        data: {
          dispatch: {
            id: 'DSP-1',
            taskId: 'CT-1',
            mode: 'session',
            state: 'running',
            workerSessionId: 'AGS-2',
            recipientSessionId: 'AGS-2',
            fenceEpoch: 1,
          },
        },
      }
    }
    if (method === 'PATCH' && url === '/api/v1/studio/collab/tasks/CT-1') {
      return {
        data: {
          task: {
            id: 'CT-1',
            state: request.body.state,
            priority: request.body.priority,
            assigneeSessionId: request.body.assigneeSessionId,
            version: 2,
          },
        },
      }
    }
    if (method === 'POST' && url === '/api/v1/studio/collab/runs/RUN-1/dispatches') {
      return {
        status: 201,
        data: {
          dispatch: {
            id: 'DSP-NEW',
            taskId: request.body.taskId,
            mode: request.body.mode,
            state: 'starting',
            recipientSessionId: request.body.recipientSessionId ?? null,
            workerSessionId: request.body.mode === 'spawn' ? 'AGS-W' : null,
          },
          ...(request.body.mode === 'spawn' ? { session: { id: 'AGS-W' } } : {}),
        },
      }
    }
    if (method === 'GET' && url === '/api/v1/studio/collab/runs/RUN-1/dispatches') {
      return {
        data: {
          items: [
            {
              id: 'DSP-1',
              taskId: 'CT-1',
              mode: 'session',
              state: 'running',
              workerSessionId: 'AGS-2',
              recipientSessionId: 'AGS-2',
              fenceEpoch: 1,
            },
          ],
        },
      }
    }
    if (method === 'POST' && url === '/api/v1/studio/collab/dispatches/DSP-1/actions') {
      const next =
        request.body.action === 'stop'
          ? 'canceled'
          : request.body.action === 'abandon'
            ? 'abandoned'
            : request.body.action === 'release'
              ? 'settled'
              : 'running'
      return { data: { dispatch: { id: 'DSP-1', state: next }, action: request.body.action } }
    }
    if (method === 'GET' && url === '/api/v1/studio/collab/workers') {
      return {
        data: {
          items: [
            {
              sessionId: 'AGS-2',
              runId: 'RUN-ENV',
              role: 'worker',
              agentId: 'claude',
              state: 'running',
              title: 'Worker',
              currentDispatch: { id: 'DSP-1', state: 'running' },
              lastActivityAt: '2026-12-25T00:00:00.000Z',
            },
          ],
        },
      }
    }
    if (method === 'GET' && url === '/api/v1/studio/collab/workers/AGS-2/read') {
      return {
        data: {
          sessionId: 'AGS-2',
          items: [
            {
              seq: 3,
              kind: 'message',
              role: 'assistant',
              summary: 'done',
              createdAt: '2026-12-25T00:00:03.000Z',
            },
          ],
          nextAfter: 3,
        },
      }
    }
    if (method === 'GET' && url === '/api/v1/studio/collab/runs/RUN-1/gates') {
      return {
        data: { items: [{ id: 'GATE-1', state: 'open', title: 'Gate', taskId: 'CT-1' }] },
      }
    }
    if (method === 'POST' && url === '/api/v1/studio/collab/runs/RUN-1/gates') {
      return {
        status: 201,
        data: {
          gate: {
            id: 'GATE-NEW',
            state: 'open',
            title: request.body.title,
            options: request.body.options,
          },
        },
      }
    }
    if (method === 'POST' && url === '/api/v1/studio/collab/gates/GATE-1/resolve') {
      return {
        data: {
          gate: {
            id: 'GATE-1',
            state: 'resolved',
            resolution: request.body.resolution,
            note: request.body.note,
          },
        },
      }
    }
    if (method === 'GET' && url === '/api/v1/studio/agent-sessions/AGS-2') {
      return {
        data: {
          session: {
            id: 'AGS-2',
            agentId: 'claude',
            mode: 'chat',
            state: nextState('AGS-2'),
            title: 'Worker',
            worktreePath: '/wt/w',
          },
        },
      }
    }
    return { status: 404, error: { code: 'RESOURCE_NOT_FOUND', message: `not found: ${url}` } }
  })
  t.after(() => mock.close())
  const env = {
    MATRIX_API_TOKEN: token,
    MATRIX_API_BASE: mock.url,
    MATRIX_COLLAB_RUN_ID: 'RUN-ENV',
  }
  const outputs = []
  const run = async (args) => {
    const result = await runCli(args, { env })
    outputs.push(result)
    assertNoSecrets(result, [token])
    return result
  }
  const last = () => mock.requests.at(-1)

  let before = mock.requests.length
  let result = await run([
    'collab',
    'run',
    'create',
    '--space',
    'SPC-1',
    '--title',
    'Fix',
    '--goal',
    'Goal',
    '--coordinator',
    'codex',
    '--mode',
    'chat',
    '--model',
    'm',
    '--effort',
    'high',
    '--worktree-mode',
    'new',
    '--json',
  ])
  assert.equal(result.code, 0, result.stderr)
  let req = requestSince(mock, before).at(-1)
  assert.equal(req.method, 'POST')
  assert.equal(req.path, '/api/v1/studio/collab/runs')
  assert.deepEqual(req.body, {
    spaceId: 'SPC-1',
    title: 'Fix',
    goal: 'Goal',
    coordinator: {
      agentId: 'codex',
      mode: 'chat',
      model: 'm',
      effort: 'high',
      worktreeMode: 'new',
    },
    startCoordinator: true,
  })
  let data = parseJson(result.stdout).data
  assert.equal(data.run.id, 'RUN-NEW')
  assert.equal(data.coordinatorSession.id, 'AGS-C')

  result = await run([
    'collab',
    'run',
    'list',
    '--space',
    'SPC-1',
    '--state',
    'active',
    '--limit',
    '5',
    '--json',
  ])
  assert.equal(result.code, 0, result.stderr)
  assert.equal(last().path, '/api/v1/studio/collab/runs')
  assert.deepEqual(last().query, { spaceId: 'SPC-1', state: 'active', limit: '5' })
  assert.equal(parseJson(result.stdout).data.items[0].id, 'RUN-ENV')

  result = await run(['collab', 'run', 'current', '--json'])
  assert.equal(result.code, 0, result.stderr)
  assert.equal(last().path, '/api/v1/studio/collab/runs/RUN-ENV')
  data = parseJson(result.stdout).data
  assert.equal(data.mode, 'operator')
  assert.equal(data.runId, 'RUN-ENV')
  assert.equal(data.source, 'env')
  assert.equal(data.run.id, 'RUN-ENV')

  result = await run(['collab', 'run', 'current', '--run', 'RUN-1', '--json'])
  assert.equal(result.code, 0, result.stderr)
  assert.equal(last().path, '/api/v1/studio/collab/runs/RUN-1')
  assert.equal(parseJson(result.stdout).data.source, 'flag')

  result = await run(['collab', 'run', 'show', 'RUN-1', '--json'])
  assert.equal(result.code, 0, result.stderr)
  assert.equal(last().path, '/api/v1/studio/collab/runs/RUN-1')
  assert.equal(parseJson(result.stdout).data.run.id, 'RUN-1')
  const humanShow = await run(['collab', 'run', 'show', 'RUN-1'])
  assert.equal(humanShow.code, 0, humanShow.stderr)
  assert.match(humanShow.stdout, /Fix Run/)
  assert.match(humanShow.stdout, /Task One/)

  before = mock.requests.length
  result = await run(['collab', 'run', 'use', 'RUN-2', '--json'])
  assert.equal(result.code, 0, result.stderr)
  assert.equal(mock.requests.length, before)
  data = parseJson(result.stdout).data
  assert.equal(data.runId, 'RUN-2')
  assert.equal(data.env.MATRIX_COLLAB_RUN_ID, 'RUN-2')
  const humanUse = await run(['collab', 'run', 'use', 'RUN-2'])
  assert.equal(humanUse.code, 0, humanUse.stderr)
  assert.equal(JSON.parse(humanUse.stdout).runId, 'RUN-2')

  before = mock.requests.length
  result = await run(['collab', 'run', 'close', 'RUN-1', '--json'])
  assert.equal(result.code, 0, result.stderr)
  req = requestSince(mock, before).at(-1)
  assert.equal(req.method, 'PATCH')
  assert.equal(req.path, '/api/v1/studio/collab/runs/RUN-1')
  assert.deepEqual(req.body, { state: 'completed' })
  assert.equal(parseJson(result.stdout).data.run.state, 'completed')

  before = mock.requests.length
  result = await run(['collab', 'run', 'close', '--run', 'RUN-1', '--force', '--json'])
  assert.equal(result.code, 0, result.stderr)
  const closeReqs = requestSince(mock, before)
  assert.equal(closeReqs.length, 2)
  assert.equal(closeReqs[0].method, 'PATCH')
  assert.deepEqual(closeReqs[0].body, { state: 'canceled' })
  assert.equal(closeReqs[1].method, 'POST')
  assert.equal(closeReqs[1].path, '/api/v1/studio/collab/runs/RUN-1/reset')
  assert.deepEqual(closeReqs[1].body, { confirm: true })
  data = parseJson(result.stdout).data
  assert.equal(data.run.state, 'canceled')
  assert.equal(data.reset.canceledTasks, 1)

  before = mock.requests.length
  result = await run([
    'collab',
    'send',
    '--run',
    'RUN-1',
    '--to',
    '@coordinator',
    '--kind',
    'ask',
    '--body',
    'hi',
    '--no-deliver',
    '--json',
  ])
  assert.equal(result.code, 0, result.stderr)
  req = requestSince(mock, before).at(-1)
  assert.equal(req.method, 'POST')
  assert.equal(req.path, '/api/v1/studio/collab/runs/RUN-1/messages')
  assert.equal(req.body.kind, 'ask')
  assert.deepEqual(req.body.to, { kind: 'coordinator' })
  assert.equal(req.body.body, 'hi')
  assert.equal(req.body.deliver, false)
  assert.ok(/^cli-/.test(req.body.clientId))
  assert.equal(parseJson(result.stdout).data.message.id, 'CMSG-COORD')

  result = await run([
    'collab',
    'send',
    '--to',
    'AGS-2',
    '--kind',
    'info',
    '--body',
    'to session',
    '--run',
    'RUN-1',
    '--json',
  ])
  assert.equal(result.code, 0, result.stderr)
  req = last()
  assert.deepEqual(req.body.to, { kind: 'session', sessionId: 'AGS-2' })
  assert.equal(req.body.deliver, undefined)

  result = await run([
    'collab',
    'send',
    '--to',
    '@broadcast',
    '--kind',
    'result',
    '--body',
    'all',
    '--run',
    'RUN-1',
    '--json',
  ])
  assert.equal(result.code, 0, result.stderr)
  assert.deepEqual(last().body.to, { kind: 'broadcast' })

  before = mock.requests.length
  result = await run([
    'collab',
    'send',
    '--to',
    'AGS-2',
    '--kind',
    'ask',
    '--body',
    'wait',
    '--run',
    'RUN-1',
    '--wait',
    '--timeout',
    '2000',
    '--json',
  ])
  assert.equal(result.code, 0, result.stderr)
  const sendWaitReqs = requestSince(mock, before)
  assert.equal(sendWaitReqs[0].method, 'POST')
  assert.ok(
    sendWaitReqs.some(
      (entry) => entry.method === 'GET' && entry.path === '/api/v1/studio/agent-sessions/AGS-2',
    ),
  )
  data = parseJson(result.stdout).data
  assert.equal(data.applied, true)
  assert.equal(data.waited, true)
  assert.equal(data.sessionState, 'idle')

  result = await run([
    'collab',
    'ask',
    '--run',
    'RUN-1',
    '--body',
    'question',
    '--task',
    'CT-1',
    '--json',
  ])
  assert.equal(result.code, 0, result.stderr)
  req = last()
  assert.equal(req.path, '/api/v1/studio/collab/runs/RUN-1/messages')
  assert.equal(req.body.kind, 'ask')
  assert.deepEqual(req.body.to, { kind: 'coordinator' })
  assert.equal(req.body.taskId, 'CT-1')

  before = mock.requests.length
  result = await run([
    'collab',
    'reply',
    'CMSG-PARENT',
    '--run',
    'RUN-1',
    '--body',
    'answer',
    '--json',
  ])
  assert.equal(result.code, 0, result.stderr)
  const replyReqs = requestSince(mock, before)
  assert.equal(replyReqs.length, 2)
  assert.equal(replyReqs[0].method, 'GET')
  assert.equal(replyReqs[0].path, '/api/v1/studio/collab/runs/RUN-1/messages')
  assert.equal(replyReqs[1].method, 'POST')
  assert.equal(replyReqs[1].path, '/api/v1/studio/collab/runs/RUN-1/messages')
  assert.equal(replyReqs[1].body.kind, 'reply')
  assert.equal(replyReqs[1].body.replyTo, 'CMSG-PARENT')
  assert.deepEqual(replyReqs[1].body.to, { kind: 'session', sessionId: 'AGS-2' })
  assert.equal(replyReqs[1].body.body, 'answer')

  before = mock.requests.length
  result = await run(['collab', 'inbox', '--run', 'RUN-1', '--unread', '--after', '3', '--json'])
  assert.equal(result.code, 0, result.stderr)
  const inboxReqs = requestSince(mock, before)
  assert.equal(inboxReqs[0].path, '/api/v1/studio/collab/runs/RUN-1')
  assert.equal(inboxReqs[1].path, '/api/v1/studio/collab/runs/RUN-1/messages')
  assert.deepEqual(inboxReqs[1].query, { limit: '200', after: '3' })
  data = parseJson(result.stdout).data
  assert.equal(data.mode, 'operator')
  assert.equal(data.runId, 'RUN-1')
  assert.equal(data.messages[0].id, 'CMSG-PARENT')

  before = mock.requests.length
  result = await run(['collab', 'check', '--run', 'RUN-1', '--json'])
  assert.equal(result.code, 0, result.stderr)
  assert.equal(last().path, '/api/v1/studio/collab/runs/RUN-1')
  data = parseJson(result.stdout).data
  assert.equal(data.mode, 'operator')
  assert.equal(data.runId, 'RUN-1')
  assert.equal(data.tasks.length, 1)
  assert.equal(data.openGates.length, 1)

  before = mock.requests.length
  result = await run([
    'collab',
    'task',
    'create',
    '--run',
    'RUN-1',
    '--title',
    'Task new',
    '--description',
    'desc',
    '--priority',
    '3',
    '--labels',
    'a,b',
    '--assignee',
    'AGS-2',
    '--json',
  ])
  assert.equal(result.code, 0, result.stderr)
  req = requestSince(mock, before).at(-1)
  assert.equal(req.method, 'POST')
  assert.equal(req.path, '/api/v1/studio/collab/tasks')
  assert.deepEqual(req.body, {
    runId: 'RUN-1',
    title: 'Task new',
    description: 'desc',
    priority: 3,
    labels: ['a', 'b'],
    assigneeSessionId: 'AGS-2',
  })
  assert.equal(parseJson(result.stdout).data.task.id, 'CT-NEW')

  before = mock.requests.length
  result = await run([
    'collab',
    'task',
    'list',
    '--run',
    'RUN-1',
    '--state',
    'todo',
    '--assignee',
    'AGS-2',
    '--json',
  ])
  assert.equal(result.code, 0, result.stderr)
  req = requestSince(mock, before).at(-1)
  assert.equal(req.path, '/api/v1/studio/collab/runs/RUN-1/tasks')
  assert.deepEqual(req.query, { state: 'todo', assignee: 'AGS-2' })
  assert.equal(parseJson(result.stdout).data.items[0].id, 'CT-1')

  before = mock.requests.length
  result = await run(['collab', 'task', 'show', 'CT-1', '--run', 'RUN-1', '--json'])
  assert.equal(result.code, 0, result.stderr)
  assert.equal(last().path, '/api/v1/studio/collab/tasks/CT-1')
  assert.equal(parseJson(result.stdout).data.task.id, 'CT-1')

  before = mock.requests.length
  result = await run([
    'collab',
    'task',
    'update',
    'CT-1',
    '--state',
    'done',
    '--priority',
    '5',
    '--assignee',
    'AGS-3',
    '--json',
  ])
  assert.equal(result.code, 0, result.stderr)
  req = requestSince(mock, before).at(-1)
  assert.equal(req.method, 'PATCH')
  assert.equal(req.path, '/api/v1/studio/collab/tasks/CT-1')
  assert.deepEqual(req.body, { state: 'done', priority: 5, assigneeSessionId: 'AGS-3' })
  assert.equal(parseJson(result.stdout).data.task.state, 'done')

  before = mock.requests.length
  result = await run([
    'collab',
    'dispatch',
    'CT-1',
    '--to',
    'AGS-2',
    '--prompt',
    'extra',
    '--run',
    'RUN-1',
    '--json',
  ])
  assert.equal(result.code, 0, result.stderr)
  req = requestSince(mock, before).at(-1)
  assert.equal(req.method, 'POST')
  assert.equal(req.path, '/api/v1/studio/collab/runs/RUN-1/dispatches')
  assert.deepEqual(req.body, {
    taskId: 'CT-1',
    mode: 'session',
    recipientSessionId: 'AGS-2',
    prompt: 'extra',
  })
  assert.equal(parseJson(result.stdout).data.dispatch.id, 'DSP-NEW')

  before = mock.requests.length
  result = await run([
    'collab',
    'dispatch',
    'CT-1',
    '--new',
    '--agent',
    'claude',
    '--mode',
    'terminal',
    '--model',
    'm2',
    '--effort',
    'high',
    '--project',
    'PRJ-1',
    '--profile',
    'PRF-1',
    '--worktree-mode',
    'dedicated',
    '--prompt',
    'spawn',
    '--run',
    'RUN-1',
    '--json',
  ])
  assert.equal(result.code, 0, result.stderr)
  req = requestSince(mock, before).at(-1)
  assert.equal(req.path, '/api/v1/studio/collab/runs/RUN-1/dispatches')
  assert.deepEqual(req.body, {
    taskId: 'CT-1',
    mode: 'spawn',
    spawn: {
      agentId: 'claude',
      mode: 'terminal',
      model: 'm2',
      effort: 'high',
      profileId: 'PRF-1',
      projectId: 'PRJ-1',
      worktreeMode: 'dedicated',
    },
    prompt: 'spawn',
  })
  data = parseJson(result.stdout).data
  assert.equal(data.dispatch.id, 'DSP-NEW')
  assert.equal(data.session.id, 'AGS-W')

  before = mock.requests.length
  result = await run(['collab', 'dispatch', 'list', '--run', 'RUN-1', '--json'])
  assert.equal(result.code, 0, result.stderr)
  assert.equal(last().path, '/api/v1/studio/collab/runs/RUN-1/dispatches')
  assert.equal(parseJson(result.stdout).data.items[0].id, 'DSP-1')

  before = mock.requests.length
  result = await run(['collab', 'dispatch', 'show', 'DSP-1', '--run', 'RUN-1', '--json'])
  assert.equal(result.code, 0, result.stderr)
  assert.equal(last().path, '/api/v1/studio/collab/dispatches/DSP-1')
  assert.equal(parseJson(result.stdout).data.dispatch.id, 'DSP-1')

  for (const [sub, expectedState] of [
    ['stop', 'canceled'],
    ['abandon', 'abandoned'],
    ['release', 'settled'],
  ]) {
    before = mock.requests.length
    result = await run(['collab', 'dispatch', sub, 'DSP-1', '--json'])
    assert.equal(result.code, 0, result.stderr)
    req = requestSince(mock, before).at(-1)
    assert.equal(req.method, 'POST')
    assert.equal(req.path, '/api/v1/studio/collab/dispatches/DSP-1/actions')
    const actionName = sub === 'release' ? 'release' : sub
    assert.deepEqual(req.body, { action: actionName })
    assert.equal(parseJson(result.stdout).data.dispatch.state, expectedState)
  }

  before = mock.requests.length
  result = await run(['collab', 'worker', 'list', '--run', 'RUN-1', '--json'])
  assert.equal(result.code, 0, result.stderr)
  assert.equal(last().path, '/api/v1/studio/collab/workers')
  assert.deepEqual(last().query, { runId: 'RUN-1' })
  assert.equal(parseJson(result.stdout).data.items[0].sessionId, 'AGS-2')

  before = mock.requests.length
  result = await run(['collab', 'worker', 'show', 'AGS-2', '--run', 'RUN-1', '--json'])
  assert.equal(result.code, 0, result.stderr)
  const showReqs = requestSince(mock, before)
  assert.ok(showReqs.some((entry) => entry.path === '/api/v1/studio/agent-sessions/AGS-2'))
  assert.ok(showReqs.some((entry) => entry.path === '/api/v1/studio/collab/workers'))
  data = parseJson(result.stdout).data
  assert.equal(data.session.id, 'AGS-2')
  assert.equal(data.worker.sessionId, 'AGS-2')

  before = mock.requests.length
  result = await run([
    'collab',
    'worker',
    'read',
    'AGS-2',
    '--after',
    '2',
    '--limit',
    '5',
    '--json',
  ])
  assert.equal(result.code, 0, result.stderr)
  req = requestSince(mock, before).at(-1)
  assert.equal(req.path, '/api/v1/studio/collab/workers/AGS-2/read')
  assert.deepEqual(req.query, { after: '2', limit: '5' })
  assert.equal(parseJson(result.stdout).data.items[0].seq, 3)

  for (const [sub, expectedAction, expectedState] of [
    ['stop', 'stop', 'canceled'],
    ['keep-open', 'keep_open', 'running'],
    ['release', 'release', 'settled'],
  ]) {
    before = mock.requests.length
    result = await run(['collab', 'worker', sub, 'AGS-2', '--run', 'RUN-1', '--json'])
    assert.equal(result.code, 0, result.stderr)
    const reqs = requestSince(mock, before)
    const actionReq = reqs.find(
      (entry) => entry.method === 'POST' && entry.path === '/api/v1/studio/collab/dispatches/DSP-1/actions',
    )
    assert.ok(actionReq, `worker ${sub} 应调用 dispatch actions`)
    assert.deepEqual(actionReq.body, { action: expectedAction })
    assert.equal(parseJson(result.stdout).data.dispatch.state, expectedState)
  }

  before = mock.requests.length
  result = await run([
    'collab',
    'gate',
    'create',
    '--run',
    'RUN-1',
    '--title',
    'Gate new',
    '--description',
    'd',
    '--task',
    'CT-1',
    '--options',
    'a,b',
    '--json',
  ])
  assert.equal(result.code, 0, result.stderr)
  req = requestSince(mock, before).at(-1)
  assert.equal(req.method, 'POST')
  assert.equal(req.path, '/api/v1/studio/collab/runs/RUN-1/gates')
  assert.deepEqual(req.body, {
    title: 'Gate new',
    description: 'd',
    taskId: 'CT-1',
    options: ['a', 'b'],
  })
  assert.equal(parseJson(result.stdout).data.gate.id, 'GATE-NEW')

  before = mock.requests.length
  result = await run(['collab', 'gate', 'list', '--run', 'RUN-1', '--state', 'open', '--json'])
  assert.equal(result.code, 0, result.stderr)
  req = requestSince(mock, before).at(-1)
  assert.equal(req.path, '/api/v1/studio/collab/runs/RUN-1/gates')
  assert.deepEqual(req.query, { state: 'open' })
  assert.equal(parseJson(result.stdout).data.items[0].id, 'GATE-1')

  before = mock.requests.length
  result = await run([
    'collab',
    'gate',
    'resolve',
    'GATE-1',
    '--resolution',
    'approved',
    '--note',
    'ok',
    '--json',
  ])
  assert.equal(result.code, 0, result.stderr)
  req = requestSince(mock, before).at(-1)
  assert.equal(req.method, 'POST')
  assert.equal(req.path, '/api/v1/studio/collab/gates/GATE-1/resolve')
  assert.deepEqual(req.body, { resolution: 'approved', note: 'ok' })
  assert.equal(parseJson(result.stdout).data.gate.state, 'resolved')

  assertWriteIdempotency(mock)
  for (const request of mock.requests) {
    assert.equal(request.headers.authorization, `Bearer ${token}`)
  }
  assert.ok(outputs.length > 25)
})

test('fleet command maps filters, renders a human summary, and supports local attention/filter flags', async (t) => {
  const token = 'fleet-operator-secret'
  const fleetData = {
    generatedAt: '2026-12-25T12:00:00.000Z',
    workspaces: [
      {
        id: 'SPC-1',
        name: '支付重构',
        kind: 'workspace',
        updatedAt: '2026-12-25T11:59:00.000Z',
        repos: [
          {
            projectId: 'PRJ-1',
            code: 'API',
            worktreeId: 'WT-1',
            path: '/repo/api',
            worktreePath: '/Users/alice/secret/wt',
            branch: 'agent/payment',
            baseRef: 'main',
            dirty: true,
            ahead: 2,
            behind: 0,
            ports: [5173],
            activeSessionIds: ['AGS-1'],
          },
        ],
        agents: [
          {
            sessionId: 'AGS-1',
            title: '修复支付回调',
            agentId: 'codex',
            agentName: 'Codex',
            mode: 'chat',
            state: 'running',
            model: 'gpt-6-astra',
            worktreePath: '/Users/alice/secret/wt',
            lastUserMessage: '检查回调重试逻辑',
            lastAssistantMessage: '已定位到重试计数判断',
            unread: false,
            needsAttention: false,
            updatedAt: '2026-12-25T11:58:00.000Z',
          },
          {
            sessionId: 'AGS-2',
            title: '等待确认',
            agentId: 'claude',
            agentName: 'Claude',
            mode: 'terminal',
            state: 'idle',
            model: 'claude-x',
            worktreePath: '/Users/alice/secret/wt2',
            lastUserMessage: '需要我提交吗？',
            lastAssistantMessage: '等待人工确认',
            unread: true,
            needsAttention: true,
            updatedAt: '2026-12-25T11:57:00.000Z',
          },
        ],
        browsers: [
          {
            browserId: 'BRW-1',
            title: 'Stripe Dashboard',
            url: 'https://dashboard.stripe.com',
            state: 'open',
            tabCount: 2,
            runtime: 'managed',
          },
        ],
        collabRuns: [
          {
            runId: 'RUN-1',
            title: '多仓联调',
            state: 'active',
            openTasks: 3,
            activeWorkers: 2,
          },
        ],
      },
    ],
    totals: { workspaces: 1, activeAgents: 2, runningAgents: 1, openRuns: 1 },
  }
  const mock = await startMockServer((request) => {
    if (request.method === 'GET' && request.path === '/api/v1/studio/fleet') {
      return { data: fleetData }
    }
    return { status: 404, error: { code: 'RESOURCE_NOT_FOUND', message: 'not found' } }
  })
  t.after(() => mock.close())
  const env = { MATRIX_API_TOKEN: token, MATRIX_API_BASE: mock.url }

  const jsonResult = await runCli(
    [
      'fleet',
      '--since',
      '7d',
      '--project',
      'PRJ-1',
      '--state',
      'running',
      '--agent',
      'codex',
      '--limit',
      '5',
      '--include-archived',
      '--json',
    ],
    { env },
  )
  assert.equal(jsonResult.code, 0, jsonResult.stderr)
  assertNoSecrets(jsonResult, [token])
  const req = mock.requests.at(-1)
  assert.equal(req.method, 'GET')
  assert.equal(req.path, '/api/v1/studio/fleet')
  assert.deepEqual(req.query, {
    since: '7d',
    projectId: 'PRJ-1',
    state: 'running',
    agentId: 'codex',
    limit: '5',
    includeArchived: '1',
  })
  assert.equal(req.headers.authorization, `Bearer ${token}`)
  const data = parseJson(jsonResult.stdout).data
  assert.equal(data.workspaces[0].name, '支付重构')
  assert.equal(data.totals.activeAgents, 2)
  assert.ok(data.workspaces[0].repos[0].worktreePath.endsWith('/wt'))
  assert.ok(!jsonResult.stdout.includes('/Users/alice'))

  const human = await runCli(['fleet'], { env })
  assert.equal(human.code, 0, human.stderr)
  assertNoSecrets(human, [token])
  assert.match(human.stdout, /支付重构/)
  assert.match(human.stdout, /API@agent\/payment\*/)
  assert.match(human.stdout, /Codex/)
  assert.match(human.stdout, /!/)
  assert.match(human.stdout, /Stripe Dashboard/)
  assert.match(human.stdout, /多仓联调/)
  assert.ok(!human.stdout.includes('alice'))
  assert.ok(!human.stdout.includes('/Users'))

  const attention = await runCli(['fleet', '--needs-attention', '--json'], { env })
  assert.equal(attention.code, 0, attention.stderr)
  assert.equal(mock.requests.at(-1).query.needsAttention, '1')
  const attentionData = parseJson(attention.stdout).data
  assert.equal(attentionData.workspaces.length, 1)
  assert.equal(attentionData.workspaces[0].agents.length, 1)
  assert.equal(attentionData.workspaces[0].agents[0].sessionId, 'AGS-2')
  assert.deepEqual(attentionData.totals, {
    workspaces: 1,
    activeAgents: 1,
    runningAgents: 0,
    openRuns: 1,
  })

  const filtered = await runCli(['fleet', '--filter', '不存在的文本', '--json'], { env })
  assert.equal(filtered.code, 0, filtered.stderr)
  const filteredData = parseJson(filtered.stdout).data
  assert.equal(filteredData.workspaces.length, 0)
  assert.equal(filteredData.totals.workspaces, 0)

  const badFlag = await runCli(['fleet', '--json', '--needs-attention', 'extra'], { env })
  assert.equal(badFlag.code, 2)
  assert.equal(parseJson(badFlag.stderr).error.code, 'USAGE')
})

test('browser operator commands map to browser routes, persist screenshots, and require --browser', async (t) => {
  const token = 'browser-operator-secret'
  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'matrix-browser-cli-'))
  const outPath = path.join(tempDir, 'shots', 'screen.png')
  t.after(() => {
    fs.rmSync(tempDir, { recursive: true, force: true })
  })
  const mock = await startMockServer((request) => {
    const url = request.path
    const method = request.method
    if (method === 'GET' && url === '/api/v1/studio/browsers/BRW-1') {
      return {
        data: {
          browser: {
            browserId: 'BRW-1',
            state: 'open',
            title: 'Demo',
            url: 'https://example.com',
            activeTabId: 'TAB-1',
            tabs: [
              {
                tabId: 'TAB-1',
                title: 'Home',
                url: 'https://example.com',
                active: true,
                annotationsCount: 1,
              },
              {
                tabId: 'TAB-2',
                title: 'Docs',
                url: 'https://example.com/docs',
                active: false,
              },
            ],
          },
        },
      }
    }
    if (method === 'GET' && url === '/api/v1/studio/browsers/BRW-1/snapshot') {
      return {
        data: {
          tabId: 'TAB-1',
          snapshotRevision: 4,
          nodes: [
            { ref: '@e1', role: 'button', name: 'Submit', children: [] },
            { ref: '@e2', role: 'textbox', name: 'Email', value: 'a@b.c' },
          ],
          truncated: false,
          annotations: [{ id: 'ANN-1', body: 'note' }],
        },
      }
    }
    if (method === 'POST' && url === '/api/v1/studio/browsers/BRW-1/actions') {
      return {
        data: {
          browser: { browserId: 'BRW-1', state: 'open' },
          action: request.body.action,
          result: { ok: true },
        },
      }
    }
    if (method === 'GET' && url === '/api/v1/studio/browsers/BRW-1/screenshot') {
      return { raw: 'PNGDATA-TEST', contentType: 'image/png' }
    }
    if (method === 'GET' && url === '/api/v1/studio/browsers/BRW-1/records') {
      return {
        data: {
          items: [
            {
              kind: 'network',
              method: 'GET',
              url: 'https://example.com/api',
              timestamp: '2026-12-25T00:00:00Z',
            },
            {
              kind: 'console',
              level: 'log',
              text: 'hello',
              timestamp: '2026-12-25T00:00:01Z',
            },
          ],
        },
      }
    }
    if (
      method === 'POST' &&
      url === '/api/v1/studio/browsers/BRW-1/tabs/TAB-1/annotations'
    ) {
      return {
        status: 201,
        data: {
          annotation: {
            id: 'ANN-2',
            body: request.body.body,
            selectedRef: request.body.selectedRef,
          },
        },
      }
    }
    return { status: 404, error: { code: 'RESOURCE_NOT_FOUND', message: `not found: ${url}` } }
  })
  t.after(() => mock.close())
  const env = { MATRIX_API_TOKEN: token, MATRIX_API_BASE: mock.url }
  const outputs = []
  const run = async (args) => {
    const result = await runCli(args, { env })
    outputs.push(result)
    assertNoSecrets(result, [token])
    return result
  }
  const last = () => mock.requests.at(-1)

  let result = await run(['browser', 'tabs', '--browser', 'BRW-1', '--json'])
  assert.equal(result.code, 0, result.stderr)
  assert.equal(last().path, '/api/v1/studio/browsers/BRW-1')
  let data = parseJson(result.stdout).data
  assert.equal(data.browserId, 'BRW-1')
  assert.equal(data.activeTabId, 'TAB-1')
  assert.equal(data.tabs.length, 2)
  const tabsHuman = await run(['browser', 'tabs', '--browser', 'BRW-1'])
  assert.equal(tabsHuman.code, 0, tabsHuman.stderr)
  assert.match(tabsHuman.stdout, /Home/)
  assert.match(tabsHuman.stdout, /TAB-1/)

  let before = mock.requests.length
  result = await run([
    'browser',
    'snapshot',
    '--browser',
    'BRW-1',
    '--tab',
    'TAB-1',
    '--depth',
    '5',
    '--max-nodes',
    '100',
    '--json',
  ])
  assert.equal(result.code, 0, result.stderr)
  let req = requestSince(mock, before).at(-1)
  assert.equal(req.path, '/api/v1/studio/browsers/BRW-1/snapshot')
  assert.deepEqual(req.query, { tabId: 'TAB-1', depth: '5', maxNodes: '100' })
  data = parseJson(result.stdout).data
  assert.equal(data.snapshotRevision, 4)
  assert.equal(data.nodes[0].ref, '@e1')
  const snapshotHuman = await run(['browser', 'snapshot', '--browser', 'BRW-1', '--tab', 'TAB-1'])
  assert.equal(snapshotHuman.code, 0, snapshotHuman.stderr)
  assert.match(snapshotHuman.stdout, /@e1/)
  assert.match(snapshotHuman.stdout, /Submit/)
  assert.match(snapshotHuman.stdout, /@e2/)

  before = mock.requests.length
  result = await run(['browser', 'click', '--browser', 'BRW-1', '--ref', '@e1', '--json'])
  assert.equal(result.code, 0, result.stderr)
  req = requestSince(mock, before).at(-1)
  assert.equal(req.method, 'POST')
  assert.equal(req.path, '/api/v1/studio/browsers/BRW-1/actions')
  assert.deepEqual(req.body, { action: 'click', elementRef: '@e1' })
  data = parseJson(result.stdout).data
  assert.equal(data.browserId, 'BRW-1')
  assert.equal(data.action, 'click')

  result = await run(['browser', 'click', '--browser', 'BRW-1', '--selector', 'button.ok', '--json'])
  assert.equal(result.code, 0, result.stderr)
  assert.deepEqual(last().body, { action: 'click', selector: 'button.ok' })

  result = await run(['browser', 'click', '--browser', 'BRW-1', '--x', '10', '--y', '20', '--json'])
  assert.equal(result.code, 0, result.stderr)
  assert.deepEqual(last().body, { action: 'click', x: 10, y: 20 })

  before = mock.requests.length
  const badClick = await run(['browser', 'click', '--browser', 'BRW-1', '--json'])
  assert.equal(badClick.code, 2)
  assert.equal(parseJson(badClick.stderr).error.code, 'USAGE')
  assert.equal(mock.requests.length, before)

  before = mock.requests.length
  result = await run([
    'browser',
    'fill',
    '--browser',
    'BRW-1',
    '--ref',
    '@e2',
    '--value',
    'hello',
    '--json',
  ])
  assert.equal(result.code, 0, result.stderr)
  req = requestSince(mock, before).at(-1)
  assert.equal(req.path, '/api/v1/studio/browsers/BRW-1/actions')
  assert.deepEqual(req.body, { action: 'fill', elementRef: '@e2', value: 'hello' })

  result = await run([
    'browser',
    'navigate',
    '--browser',
    'BRW-1',
    '--url',
    'https://example.com/next',
    '--json',
  ])
  assert.equal(result.code, 0, result.stderr)
  assert.deepEqual(last().body, { action: 'navigate', url: 'https://example.com/next' })

  result = await run([
    'browser',
    'eval',
    '--browser',
    'BRW-1',
    '--expression',
    'document.title',
    '--await-promise',
    '--json',
  ])
  assert.equal(result.code, 0, result.stderr)
  assert.deepEqual(last().body, {
    action: 'eval',
    expression: 'document.title',
    awaitPromise: true,
  })

  before = mock.requests.length
  result = await run([
    'browser',
    'records',
    '--browser',
    'BRW-1',
    '--kind',
    'network',
    '--after',
    '5',
    '--limit',
    '10',
    '--json',
  ])
  assert.equal(result.code, 0, result.stderr)
  req = requestSince(mock, before).at(-1)
  assert.equal(req.path, '/api/v1/studio/browsers/BRW-1/records')
  assert.deepEqual(req.query, { kind: 'network', after: '5', limit: '10' })
  const recordsData = parseJson(result.stdout).data
  assert.equal(recordsData.items.length, 2)
  assert.equal(recordsData.items[0].kind, 'network')

  before = mock.requests.length
  result = await run([
    'browser',
    'annotate',
    '--browser',
    'BRW-1',
    '--tab',
    'TAB-1',
    '--body',
    'check button',
    '--ref',
    '@e1',
    '--url',
    'https://example.com',
    '--json',
  ])
  assert.equal(result.code, 0, result.stderr)
  req = requestSince(mock, before).at(-1)
  assert.equal(req.method, 'POST')
  assert.equal(req.path, '/api/v1/studio/browsers/BRW-1/tabs/TAB-1/annotations')
  assert.deepEqual(req.body, {
    body: 'check button',
    url: 'https://example.com',
    selectedRef: '@e1',
  })
  assert.equal(parseJson(result.stdout).data.annotation.id, 'ANN-2')

  before = mock.requests.length
  result = await run(['browser', 'annotate', '--browser', 'BRW-1', '--body', 'auto tab', '--json'])
  assert.equal(result.code, 0, result.stderr)
  const autoTabReqs = requestSince(mock, before)
  assert.equal(autoTabReqs.length, 2)
  assert.equal(autoTabReqs[0].method, 'GET')
  assert.equal(autoTabReqs[0].path, '/api/v1/studio/browsers/BRW-1')
  assert.equal(autoTabReqs[1].method, 'POST')
  assert.equal(autoTabReqs[1].path, '/api/v1/studio/browsers/BRW-1/tabs/TAB-1/annotations')
  assert.deepEqual(autoTabReqs[1].body, { body: 'auto tab' })

  before = mock.requests.length
  result = await run([
    'browser',
    'screenshot',
    '--browser',
    'BRW-1',
    '--out',
    outPath,
    '--json',
  ])
  assert.equal(result.code, 0, result.stderr)
  req = requestSince(mock, before).at(-1)
  assert.equal(req.method, 'GET')
  assert.equal(req.path, '/api/v1/studio/browsers/BRW-1/screenshot')
  assert.equal(fs.readFileSync(outPath, 'utf8'), 'PNGDATA-TEST')
  data = parseJson(result.stdout).data
  assert.equal(data.saved, true)
  assert.equal(data.bytes, 12)
  assert.equal(data.contentType, 'image/png')
  assert.ok(!result.stdout.includes('UE5HREFUQS1URVNU'))
  assert.ok(!result.stdout.includes(tempDir))

  result = await run(['browser', 'screenshot', '--browser', 'BRW-1', '--json'])
  assert.equal(result.code, 0, result.stderr)
  data = parseJson(result.stdout).data
  assert.equal(data.base64, Buffer.from('PNGDATA-TEST').toString('base64'))

  before = mock.requests.length
  const missingBrowser = await run(['browser', 'tabs', '--json'])
  assert.equal(missingBrowser.code, 2)
  assert.equal(parseJson(missingBrowser.stderr).error.code, 'USAGE')
  assert.equal(mock.requests.length, before)

  assertWriteIdempotency(mock)
  for (const request of mock.requests) {
    assert.equal(request.headers.authorization, `Bearer ${token}`)
  }
  assert.ok(outputs.length > 10)
})

test('agent-mode browser commands use agent-control browser routes and auto-select workspace browser', async (t) => {
  const agentToken = 'browser-agent-token-secret'
  const operatorToken = 'browser-operator-token-secret'
  const mock = await startMockServer((request) => {
    const url = request.path
    const method = request.method
    if (method === 'GET' && url === '/api/v1/studio/agent-control/browser') {
      return {
        data: {
          items: [{ browserId: 'BRW-7', state: 'open', title: 'Agent Tab' }],
        },
      }
    }
    if (method === 'GET' && url === '/api/v1/studio/agent-control/browser/BRW-7') {
      return {
        data: {
          browser: {
            browserId: 'BRW-7',
            state: 'open',
            title: 'Agent Tab',
            url: 'https://example.com',
            activeTabId: 'TAB-7',
            tabs: [
              {
                tabId: 'TAB-7',
                title: 'Agent Page',
                url: 'https://example.com',
                active: true,
              },
            ],
          },
        },
      }
    }
    if (method === 'POST' && url === '/api/v1/studio/agent-control/browser/BRW-7/actions') {
      return {
        data: { browser: { browserId: 'BRW-7' }, action: request.body.action },
      }
    }
    if (
      method === 'GET' &&
      url === '/api/v1/studio/agent-control/browser/BRW-7/snapshot'
    ) {
      return {
        data: {
          snapshot: {
            tabId: 'TAB-7',
            snapshotRevision: 1,
            nodes: [{ ref: '@e1', role: 'button', name: 'Go' }],
          },
        },
      }
    }
    if (
      method === 'POST' &&
      url === '/api/v1/studio/agent-control/browser/BRW-7/tabs/TAB-7/annotations'
    ) {
      return {
        status: 201,
        data: { annotation: { id: 'ANN-7', body: request.body.body } },
      }
    }
    if (method === 'GET' && url === '/api/v1/studio/browsers/BRW-1') {
      return {
        data: {
          browser: {
            browserId: 'BRW-1',
            tabs: [{ tabId: 'TAB-1', title: 'Operator Tab', active: true }],
            activeTabId: 'TAB-1',
          },
        },
      }
    }
    return { status: 404, error: { code: 'RESOURCE_NOT_FOUND', message: `not found: ${url}` } }
  })
  t.after(() => mock.close())
  const agentEnv = {
    MATRIX_AGENT_SESSION_ID: 'AGS-9',
    MATRIX_AGENT_TOKEN: agentToken,
    MATRIX_STUDIO_URL: mock.url,
    MATRIX_API_TOKEN: operatorToken,
  }
  const outputs = []
  const run = async (args, env = agentEnv) => {
    const result = await runCli(args, { env })
    outputs.push(result)
    assertNoSecrets(result, [agentToken, operatorToken])
    return result
  }

  let before = mock.requests.length
  let result = await run(['browser', 'tabs', '--json'])
  assert.equal(result.code, 0, result.stderr)
  let reqs = requestSince(mock, before)
  assert.deepEqual(
    reqs.map((entry) => entry.path),
    ['/api/v1/studio/agent-control/browser', '/api/v1/studio/agent-control/browser/BRW-7'],
  )
  assert.ok(reqs.every((entry) => entry.headers.authorization === `Bearer ${agentToken}`))
  let data = parseJson(result.stdout).data
  assert.equal(data.browserId, 'BRW-7')
  assert.equal(data.tabs[0].tabId, 'TAB-7')

  before = mock.requests.length
  result = await run(['browser', 'click', '--ref', '@e1', '--json'])
  assert.equal(result.code, 0, result.stderr)
  reqs = requestSince(mock, before)
  assert.equal(reqs.length, 2)
  assert.equal(reqs[0].path, '/api/v1/studio/agent-control/browser')
  assert.equal(reqs[1].method, 'POST')
  assert.equal(reqs[1].path, '/api/v1/studio/agent-control/browser/BRW-7/actions')
  assert.deepEqual(reqs[1].body, { action: 'click', elementRef: '@e1' })
  assert.ok(reqs[1].headers['idempotency-key'])

  before = mock.requests.length
  result = await run(['browser', 'annotate', '--body', 'agent note', '--ref', '@e1', '--json'])
  assert.equal(result.code, 0, result.stderr)
  reqs = requestSince(mock, before)
  assert.deepEqual(
    reqs.map((entry) => entry.path),
    [
      '/api/v1/studio/agent-control/browser',
      '/api/v1/studio/agent-control/browser/BRW-7',
      '/api/v1/studio/agent-control/browser/BRW-7/tabs/TAB-7/annotations',
    ],
  )
  assert.deepEqual(reqs[2].body, { body: 'agent note', selectedRef: '@e1' })
  assert.ok(reqs[2].headers['idempotency-key'])
  assert.equal(parseJson(result.stdout).data.annotation.id, 'ANN-7')

  before = mock.requests.length
  result = await run(['browser', 'snapshot', '--browser', 'BRW-7', '--json'])
  assert.equal(result.code, 0, result.stderr)
  assert.equal(mock.requests.at(-1).path, '/api/v1/studio/agent-control/browser/BRW-7/snapshot')
  data = parseJson(result.stdout).data
  assert.equal(data.browserId, 'BRW-7')
  assert.equal(data.snapshotRevision, 1)
  assert.equal(data.nodes[0].ref, '@e1')

  // 显式 --token 切回 operator 模式（即使环境变量仍存在）。
  before = mock.requests.length
  result = await run(['browser', 'tabs', '--browser', 'BRW-1', '--base-url', mock.url, '--token', operatorToken, '--json'])
  assert.equal(result.code, 0, result.stderr)
  reqs = requestSince(mock, before)
  assert.equal(reqs.length, 1)
  assert.equal(reqs[0].path, '/api/v1/studio/browsers/BRW-1')
  assert.equal(reqs[0].headers.authorization, `Bearer ${operatorToken}`)
  assert.equal(parseJson(result.stdout).data.browserId, 'BRW-1')

  for (const request of mock.requests) {
    assert.ok(
      request.path.startsWith('/api/v1/studio/agent-control/browser') ||
        request.path === '/api/v1/studio/browsers/BRW-1',
    )
    assert.ok(!JSON.stringify(request.headers).includes(operatorToken) ||
      request.headers.authorization === `Bearer ${operatorToken}`)
  }
  assertWriteIdempotency(mock)
  assert.ok(outputs.length >= 4)
})
