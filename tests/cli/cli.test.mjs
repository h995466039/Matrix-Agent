import test from 'node:test'
import assert from 'node:assert/strict'
import {
  ENGINE_TARGET,
  MODEL_TARGET,
  parseJson,
  runCli,
  startMockServer,
} from './helpers.mjs'

test('help, version and usage errors use stable exit codes', async () => {
  const help = await runCli(['--help'])
  assert.equal(help.code, 0)
  assert.match(help.stdout, /status/)
  assert.match(help.stdout, /projects/)
  assert.match(help.stdout, /chat/)
  assert.match(help.stdout, /approvals/)
  assert.match(help.stdout, /session-permission/)
  assert.match(help.stdout, /tool-approvals/)

  const version = await runCli(['--version'])
  assert.equal(version.code, 0)
  assert.match(version.stdout, /^matrix \d+\.\d+\.\d+/)

  const unknown = await runCli(['bogus'])
  assert.equal(unknown.code, 2)
  assert.match(unknown.stderr, /USAGE/)

  const unknownJson = await runCli(['--json', 'bogus'])
  assert.equal(unknownJson.code, 2)
  const payload = parseJson(unknownJson.stderr)
  assert.equal(payload.ok, false)
  assert.equal(payload.error.code, 'USAGE')

  const missing = await runCli(['projects', 'add'])
  assert.equal(missing.code, 2)
  assert.match(missing.stderr, /缺少必需选项 --path/)

  const badReasoning = await runCli(['chat', '--body', 'hi', '--reasoning', 'ultra'])
  assert.equal(badReasoning.code, 2)
  assert.match(badReasoning.stderr, /--reasoning/)

  const chatHelp = await runCli(['chat', '--help'])
  assert.equal(chatHelp.code, 0)
  assert.match(chatHelp.stdout, /--conversation/)

  const sessionPermissionHelp = await runCli(['session-permission', '--help'])
  assert.equal(sessionPermissionHelp.code, 0)
  assert.match(sessionPermissionHelp.stdout, /session-permission set --conversation <id> --mode/)
  assert.match(sessionPermissionHelp.stdout, /full_access/)
  assert.match(sessionPermissionHelp.stdout, /operator only/)
  assert.match(sessionPermissionHelp.stdout, /OpenCode Go/)

  const toolApprovalsHelp = await runCli(['tool-approvals', '--help'])
  assert.equal(toolApprovalsHelp.code, 0)
  assert.match(toolApprovalsHelp.stdout, /tool-approvals list/)
  assert.match(toolApprovalsHelp.stdout, /Idempotency-Key/)
  assert.match(toolApprovalsHelp.stdout, /自定义 HTTP 模型/)
})

test('connection failures exit 3 without leaking secrets', async () => {
  const mock = await startMockServer(() => ({ data: {} }))
  const url = mock.url
  await mock.close()
  const result = await runCli([
    'status',
    '--base-url',
    url,
    '--token',
    'connect-secret',
    '--timeout',
    '2',
  ])
  assert.equal(result.code, 3)
  assert.match(result.stderr, /CONNECTION_FAILED|无法连接/)
  assert.ok(!result.stderr.includes('connect-secret'))
})

test('status reads health and studio capabilities and sends bearer token', async (t) => {
  const mock = await startMockServer((request) => {
    if (request.path === '/api/v1/health') {
      return { data: { status: 'nominal', uptimeSec: 12, activeRuns: 1, dbOk: true } }
    }
    if (request.path === '/api/v1/studio/capabilities') {
      return {
        data: {
          protocol: 1,
          features: { reply: true, task: true, git: true, automations: true },
          limits: { projects: 20, body: 40000, refs: 50, attachments: 20 },
          catalogRevision: 3,
        },
      }
    }
    return { status: 404, error: { code: 'RESOURCE_NOT_FOUND', message: 'not found' } }
  })
  t.after(() => mock.close())

  const secret = 'super-secret-token-123'
  const result = await runCli(['status', '--json', '--base-url', mock.url, '--token', secret])
  assert.equal(result.code, 0, result.stderr)
  assert.ok(!result.stdout.includes(secret))
  assert.ok(!result.stderr.includes(secret))
  const payload = parseJson(result.stdout)
  assert.equal(payload.ok, true)
  assert.equal(payload.data.health.status, 'nominal')
  assert.equal(payload.data.capabilities.protocol, 1)
  assert.equal(payload.data.capabilities.catalogRevision, 3)
  assert.ok(payload.data.cliVersion)
  for (const request of mock.requests) {
    assert.equal(request.headers.authorization, `Bearer ${secret}`)
  }

  const envResult = await runCli(['status', '--base-url', mock.url], {
    env: { MATRIX_API_TOKEN: 'env-secret-456' },
  })
  assert.equal(envResult.code, 0, envResult.stderr)
  assert.match(envResult.stdout, /健康/)
  assert.ok(!envResult.stdout.includes('env-secret-456'))
  assert.equal(mock.requests.at(-1).headers.authorization, 'Bearer env-secret-456')
})

test('projects list/add redacts paths and tokens, and forwards options/headers', async (t) => {
  const token = 'top-secret-token'
  const absPath = 'C:\\Users\\alice\\secret\\proj'
  const absWorktree = 'C:\\Users\\alice\\secret\\wt'
  const mock = await startMockServer((request) => {
    if (request.method === 'GET' && request.path === '/api/v1/projects') {
      return {
        data: {
          items: [
            {
              id: 'PRJ1',
              code: 'DEMO',
              name: 'Demo',
              path: absPath,
              worktreeRoot: absWorktree,
              allowedHarnesses: ['PI'],
            },
          ],
        },
      }
    }
    if (request.method === 'POST' && request.path === '/api/v1/projects') {
      if (request.body?.code === 'BAD') {
        return {
          status: 400,
          error: {
            code: 'VALIDATION_ERROR',
            message: `bad path ${absPath} token ${token}`,
            details: { path: absPath },
          },
        }
      }
      return {
        status: 201,
        data: {
          project: {
            id: 'PRJ2',
            code: request.body.code,
            name: request.body.name,
            path: request.body.path,
            allowedHarnesses: request.body.allowedHarnesses,
          },
        },
      }
    }
    return { status: 404, error: { code: 'RESOURCE_NOT_FOUND', message: 'not found' } }
  })
  t.after(() => mock.close())

  const listJson = await runCli(['projects', 'list', '--json', '--base-url', mock.url])
  assert.equal(listJson.code, 0, listJson.stderr)
  const listPayload = parseJson(listJson.stdout)
  assert.equal(listPayload.data.items[0].path, '…/proj')
  assert.equal(listPayload.data.items[0].worktreeRoot, '…/wt')
  assert.ok(!listJson.stdout.includes('alice'))

  const listHuman = await runCli(['projects', 'list', '--base-url', mock.url])
  assert.equal(listHuman.code, 0, listHuman.stderr)
  assert.match(listHuman.stdout, /DEMO/)
  assert.ok(!listHuman.stdout.includes('alice'))
  assert.ok(!listHuman.stdout.includes('C:\\'))

  const add = await runCli([
    'projects',
    'add',
    '--path',
    absPath,
    '--code',
    'DEMO2',
    '--name',
    'Demo2',
    '--options',
    '{"allowedHarnesses":["PI","DSH"],"autoCrossReview":true}',
    '--json',
    '--base-url',
    mock.url,
    '--token',
    token,
  ])
  assert.equal(add.code, 0, add.stderr)
  const post = mock.requests.find((request) => request.method === 'POST')
  assert.ok(post.headers['content-type'].includes('application/json'))
  assert.ok(post.headers['idempotency-key'])
  assert.deepEqual(post.body, {
    allowedHarnesses: ['PI', 'DSH'],
    autoCrossReview: true,
    path: absPath,
    code: 'DEMO2',
    name: 'Demo2',
  })
  assert.equal(parseJson(add.stdout).data.project.path, '…/proj')
  assert.ok(!add.stdout.includes('alice'))
  assert.ok(!add.stdout.includes(token))

  const bad = await runCli([
    'projects',
    'add',
    '--path',
    absPath,
    '--code',
    'BAD',
    '--json',
    '--base-url',
    mock.url,
    '--token',
    token,
  ])
  assert.equal(bad.code, 1)
  const err = parseJson(bad.stderr)
  assert.equal(err.ok, false)
  assert.equal(err.error.code, 'VALIDATION_ERROR')
  assert.equal(err.error.status, 400)
  assert.ok(err.error.message.includes('***'))
  assert.ok(!err.error.message.includes(token))
  assert.ok(!err.error.message.includes('alice'))
  assert.ok(!bad.stderr.includes('alice'))

  const badHuman = await runCli([
    'projects',
    'add',
    '--path',
    absPath,
    '--code',
    'BAD',
    '--base-url',
    mock.url,
    '--token',
    token,
  ])
  assert.equal(badHuman.code, 1)
  assert.match(badHuman.stderr, /VALIDATION_ERROR/)
  assert.ok(!badHuman.stderr.includes(token))
  assert.ok(!badHuman.stderr.includes('alice'))
})

test('chat creates a studio reply, polls to completion and returns json', async (t) => {
  let polls = 0
  const mock = await startMockServer((request) => {
    if (request.method === 'GET' && request.path === '/api/v1/studio/targets') {
      return { data: { catalogRevision: 1, items: [MODEL_TARGET], nextCursor: null } }
    }
    if (request.method === 'POST' && request.path === '/api/v1/studio/conversations') {
      return {
        status: 201,
        data: {
          conversation: { id: 'CNV1', title: 'hello' },
          members: [],
          receipt: { conversationId: 'CNV1', generationId: 'GEN1', route: 'reply', state: 'queued' },
        },
      }
    }
    if (request.method === 'GET' && request.path === '/api/v1/conversations/CNV1') {
      polls += 1
      if (polls === 1) {
        return {
          data: {
            conversation: { id: 'CNV1', revision: 1 },
            studio: {
              activeGeneration: { id: 'GEN1', state: 'streaming' },
              latestGeneration: { id: 'GEN1', state: 'streaming' },
            },
            items: [
              {
                id: 'ITEM1',
                seq: 1,
                sourceType: 'studio_reply',
                body: 'Hel',
                payload: { generationId: 'GEN1', state: 'streaming' },
              },
            ],
          },
        }
      }
      return {
        data: {
          conversation: { id: 'CNV1', revision: 1 },
          studio: {
            activeGeneration: null,
            latestGeneration: {
              id: 'GEN1',
              state: 'completed',
              usage: {
                inputTokens: 1,
                outputTokens: 2,
                cachedInputTokens: 0,
                generationMs: 5,
                contextWindow: 1000,
                source: 'provider',
              },
              error: null,
            },
          },
          items: [
            {
              id: 'ITEM1',
              seq: 1,
              sourceType: 'studio_reply',
              body: 'Hello world',
              payload: { generationId: 'GEN1', state: 'completed' },
            },
          ],
        },
      }
    }
    return { status: 404, error: { code: 'RESOURCE_NOT_FOUND', message: 'not found' } }
  })
  t.after(() => mock.close())

  const secret = 'chat-secret-token'
  const result = await runCli([
    'chat',
    '--body',
    'hello',
    '--reasoning',
    'high',
    '--json',
    '--base-url',
    mock.url,
    '--token',
    secret,
  ])
  assert.equal(result.code, 0, result.stderr)
  const payload = parseJson(result.stdout)
  assert.equal(payload.ok, true)
  assert.equal(payload.data.conversationId, 'CNV1')
  assert.equal(payload.data.answer, 'Hello world')
  assert.equal(payload.data.generation.state, 'completed')
  assert.equal(payload.data.usage.outputTokens, 2)
  assert.ok(!result.stdout.includes(secret))
  assert.ok(polls >= 2)

  const post = mock.requests.find(
    (request) => request.method === 'POST' && request.path === '/api/v1/studio/conversations',
  )
  assert.ok(post.headers['idempotency-key'])
  assert.ok(post.headers['content-type'].includes('application/json'))
  assert.equal(post.headers.authorization, `Bearer ${secret}`)
  assert.equal(post.body.input.route, 'reply')
  assert.equal(post.body.input.body, 'hello')
  assert.equal(post.body.input.reasoningEffort, 'high')
  assert.deepEqual(post.body.input.target, { kind: 'model', id: 'mdl-chat', version: 1 })
  assert.ok(typeof post.body.input.clientId === 'string')
  assert.ok(!('projectIds' in post.body))
  assert.deepEqual(post.body.input.projectIds, [])
})

test('chat streams human output and supports stdin bodies', async (t) => {
  let polls = 0
  const mock = await startMockServer((request) => {
    if (request.method === 'GET' && request.path === '/api/v1/studio/targets') {
      return { data: { catalogRevision: 1, items: [MODEL_TARGET], nextCursor: null } }
    }
    if (request.method === 'POST' && request.path === '/api/v1/studio/conversations') {
      const conversationId = request.body.input.body === 'from stdin' ? 'CNVSTDIN' : 'CNVSTREAM'
      return {
        status: 201,
        data: {
          conversation: { id: conversationId },
          members: [],
          receipt: { conversationId, generationId: `GEN-${conversationId}`, route: 'reply' },
        },
      }
    }
    if (request.method === 'GET' && request.path === '/api/v1/conversations/CNVSTREAM') {
      polls += 1
      const completed = polls >= 2
      return {
        data: {
          conversation: { id: 'CNVSTREAM' },
          studio: {
            activeGeneration: completed ? null : { id: 'GEN-CNVSTREAM', state: 'streaming' },
            latestGeneration: { id: 'GEN-CNVSTREAM', state: completed ? 'completed' : 'streaming' },
          },
          items: [
            {
              seq: 1,
              sourceType: 'studio_reply',
              body: completed ? 'Hello' : 'Hel',
              payload: { generationId: 'GEN-CNVSTREAM', state: completed ? 'completed' : 'streaming' },
            },
          ],
        },
      }
    }
    if (request.method === 'GET' && request.path === '/api/v1/conversations/CNVSTDIN') {
      return {
        data: {
          conversation: { id: 'CNVSTDIN' },
          studio: {
            activeGeneration: null,
            latestGeneration: { id: 'GEN-CNVSTDIN', state: 'completed' },
          },
          items: [
            {
              seq: 1,
              sourceType: 'studio_reply',
              body: 'stdin answer',
              payload: { generationId: 'GEN-CNVSTDIN', state: 'completed' },
            },
          ],
        },
      }
    }
    return { status: 404, error: { code: 'RESOURCE_NOT_FOUND', message: 'not found' } }
  })
  t.after(() => mock.close())

  const streamed = await runCli(['chat', '--body', 'hi', '--base-url', mock.url])
  assert.equal(streamed.code, 0, streamed.stderr)
  assert.equal(streamed.stdout, 'Hello\n')
  assert.ok(polls >= 2)

  const viaStdin = await runCli(['chat', '--json', '--base-url', mock.url], {
    input: 'from stdin',
  })
  assert.equal(viaStdin.code, 0, viaStdin.stderr)
  const payload = parseJson(viaStdin.stdout)
  assert.equal(payload.data.answer, 'stdin answer')
  const posts = mock.requests.filter(
    (request) => request.method === 'POST' && request.path === '/api/v1/studio/conversations',
  )
  assert.equal(posts[1].body.input.body, 'from stdin')
})

test('chat resumes an existing studio conversation with its current revision', async (t) => {
  let posted = false
  const mock = await startMockServer((request) => {
    if (request.method === 'GET' && request.path === '/api/v1/conversations/CNV9') {
      if (!posted) {
        return {
          data: {
            conversation: { id: 'CNV9', revision: 7 },
            items: [],
          },
        }
      }
      return {
        data: {
          conversation: { id: 'CNV9', revision: 8 },
          studio: {
            activeGeneration: null,
            latestGeneration: { id: 'GEN9', state: 'completed' },
          },
          items: [
            {
              seq: 2,
              sourceType: 'studio_reply',
              body: 'resumed answer',
              payload: { generationId: 'GEN9', state: 'completed' },
            },
          ],
        },
      }
    }
    if (
      request.method === 'POST' &&
      request.path === '/api/v1/studio/conversations/CNV9/inputs'
    ) {
      posted = true
      return {
        status: 202,
        data: {
          receipt: { conversationId: 'CNV9', generationId: 'GEN9', route: 'reply' },
        },
      }
    }
    return { status: 404, error: { code: 'RESOURCE_NOT_FOUND', message: 'not found' } }
  })
  t.after(() => mock.close())

  const result = await runCli([
    'chat',
    '--conversation',
    'CNV9',
    '--target',
    'model:mdl-chat@1',
    '--body',
    'again',
    '--json',
    '--base-url',
    mock.url,
  ])
  assert.equal(result.code, 0, result.stderr)
  const payload = parseJson(result.stdout)
  assert.equal(payload.data.answer, 'resumed answer')
  const post = mock.requests.find(
    (request) => request.method === 'POST' && request.path === '/api/v1/studio/conversations/CNV9/inputs',
  )
  assert.equal(post.body.expectedConversationRevision, 7)
  assert.equal(post.body.input.route, 'reply')
  assert.deepEqual(post.body.input.target, { kind: 'model', id: 'mdl-chat', version: 1 })
  assert.ok(!mock.requests.some((request) => request.path === '/api/v1/studio/targets'))
})

test('chat surfaces real generation failures and timeouts with non-zero exit', async (t) => {
  const mock = await startMockServer((request) => {
    if (request.method === 'GET' && request.path === '/api/v1/studio/targets') {
      return { data: { catalogRevision: 1, items: [MODEL_TARGET], nextCursor: null } }
    }
    if (request.method === 'POST' && request.path === '/api/v1/studio/conversations') {
      const slow = request.body.input.body === 'slow'
      const conversationId = slow ? 'CNVSLOW' : 'CNVFAIL'
      return {
        status: 201,
        data: {
          conversation: { id: conversationId },
          members: [],
          receipt: {
            conversationId,
            generationId: slow ? 'GENSLOW' : 'GENFAIL',
            route: 'reply',
          },
        },
      }
    }
    if (request.method === 'GET' && request.path === '/api/v1/conversations/CNVFAIL') {
      return {
        data: {
          conversation: { id: 'CNVFAIL' },
          studio: {
            activeGeneration: null,
            latestGeneration: {
              id: 'GENFAIL',
              state: 'failed',
              error: { code: 'PROVIDER_ERROR', message: 'upstream exploded', retryable: false },
            },
          },
          items: [
            {
              seq: 1,
              sourceType: 'studio_reply',
              body: '',
              payload: {
                generationId: 'GENFAIL',
                state: 'failed',
                error: { code: 'PROVIDER_ERROR', message: 'upstream exploded', retryable: false },
              },
            },
          ],
        },
      }
    }
    if (request.method === 'GET' && request.path === '/api/v1/conversations/CNVSLOW') {
      return {
        data: {
          conversation: { id: 'CNVSLOW' },
          studio: {
            activeGeneration: { id: 'GENSLOW', state: 'streaming' },
            latestGeneration: { id: 'GENSLOW', state: 'streaming' },
          },
          items: [
            {
              seq: 1,
              sourceType: 'studio_reply',
              body: 'partial',
              payload: { generationId: 'GENSLOW', state: 'streaming' },
            },
          ],
        },
      }
    }
    return { status: 404, error: { code: 'RESOURCE_NOT_FOUND', message: 'not found' } }
  })
  t.after(() => mock.close())

  const failedJson = await runCli([
    'chat',
    '--body',
    'boom',
    '--json',
    '--base-url',
    mock.url,
  ])
  assert.equal(failedJson.code, 1)
  assert.equal(failedJson.stdout, '')
  const failedPayload = parseJson(failedJson.stderr)
  assert.equal(failedPayload.ok, false)
  assert.equal(failedPayload.error.code, 'PROVIDER_ERROR')
  assert.equal(failedPayload.error.message, 'upstream exploded')
  assert.equal(failedPayload.error.details.state, 'failed')
  assert.equal(failedPayload.error.details.conversationId, 'CNVFAIL')
  assert.equal(failedPayload.error.details.generationId, 'GENFAIL')
  assert.equal(failedPayload.error.details.retryable, false)

  const failedHuman = await runCli(['chat', '--body', 'boom', '--base-url', mock.url])
  assert.equal(failedHuman.code, 1)
  assert.match(failedHuman.stderr, /错误\[PROVIDER_ERROR\]: upstream exploded/)
  assert.match(failedHuman.stderr, /状态=failed/)

  const timedOut = await runCli([
    'chat',
    '--body',
    'slow',
    '--timeout',
    '0.25',
    '--json',
    '--base-url',
    mock.url,
  ])
  assert.equal(timedOut.code, 1)
  assert.equal(timedOut.stdout, '')
  const timeoutPayload = parseJson(timedOut.stderr)
  assert.equal(timeoutPayload.error.code, 'WAIT_TIMEOUT')
  assert.equal(timeoutPayload.error.details.state, 'streaming')
})

test('chat submit API errors exit 1 with the real API error', async (t) => {
  const mock = await startMockServer((request) => {
    if (request.method === 'GET' && request.path === '/api/v1/studio/targets') {
      return { data: { catalogRevision: 1, items: [MODEL_TARGET], nextCursor: null } }
    }
    if (request.method === 'POST' && request.path === '/api/v1/studio/conversations') {
      return {
        status: 409,
        error: { code: 'VERSION_CONFLICT', message: '会话版本已变化', details: { currentRevision: 9 } },
      }
    }
    return { status: 404, error: { code: 'RESOURCE_NOT_FOUND', message: 'not found' } }
  })
  t.after(() => mock.close())

  const result = await runCli(['chat', '--body', 'hello', '--json', '--base-url', mock.url])
  assert.equal(result.code, 1)
  assert.equal(result.stdout, '')
  const payload = parseJson(result.stderr)
  assert.equal(payload.error.code, 'VERSION_CONFLICT')
  assert.equal(payload.error.message, '会话版本已变化')
  assert.equal(payload.error.status, 409)
  assert.equal(payload.error.details.currentRevision, 9)
})

test('task submits studio task input with project, engine and intent', async (t) => {
  const mock = await startMockServer((request) => {
    if (request.method === 'GET' && request.path === '/api/v1/studio/targets') {
      return { data: { catalogRevision: 1, items: [ENGINE_TARGET], nextCursor: null } }
    }
    if (request.method === 'POST' && request.path === '/api/v1/studio/conversations') {
      return {
        status: 201,
        data: {
          conversation: { id: 'CNVT' },
          members: [],
          receipt: {
            conversationId: 'CNVT',
            turnId: 'TURN1',
            inputId: 'IN1',
            route: 'task',
            state: 'accepted',
            intent: 'inspect',
            target: { kind: 'engine', id: 'eng-pi', version: 1 },
            projectIds: ['PRJ1'],
          },
        },
      }
    }
    return { status: 404, error: { code: 'RESOURCE_NOT_FOUND', message: 'not found' } }
  })
  t.after(() => mock.close())

  const result = await runCli([
    'task',
    '--project',
    'PRJ1',
    '--engine',
    'pi',
    '--intent',
    'inspect',
    '--body',
    'fix it',
    '--json',
    '--base-url',
    mock.url,
  ])
  assert.equal(result.code, 0, result.stderr)
  const payload = parseJson(result.stdout)
  assert.equal(payload.data.conversationId, 'CNVT')
  assert.equal(payload.data.receipt.route, 'task')
  const post = mock.requests.find(
    (request) => request.method === 'POST' && request.path === '/api/v1/studio/conversations',
  )
  assert.ok(post.headers['idempotency-key'])
  assert.ok(post.headers['content-type'].includes('application/json'))
  assert.deepEqual(post.body.projectIds, ['PRJ1'])
  assert.equal(post.body.input.route, 'task')
  assert.deepEqual(post.body.input.projectIds, ['PRJ1'])
  assert.equal(post.body.input.intent, 'inspect')
  assert.equal(post.body.input.body, 'fix it')
  assert.deepEqual(post.body.input.target, { kind: 'engine', id: 'eng-pi', version: 1 })

  const human = await runCli([
    'task',
    '--project',
    'PRJ1',
    '--engine',
    'pi',
    '--intent',
    'inspect',
    '--body',
    'fix it',
    '--base-url',
    mock.url,
  ])
  assert.equal(human.code, 0, human.stderr)
  assert.match(human.stdout, /route=task/)
  assert.match(human.stdout, /CNVT/)

  const missingProject = await runCli(['task', '--engine', 'pi', '--body', 'x'])
  assert.equal(missingProject.code, 2)
  assert.match(missingProject.stderr, /--project/)
})

test('task can append to an existing studio conversation', async (t) => {
  const mock = await startMockServer((request) => {
    if (request.method === 'GET' && request.path === '/api/v1/conversations/CNV5') {
      return { data: { conversation: { id: 'CNV5', revision: 3 } } }
    }
    if (request.method === 'POST' && request.path === '/api/v1/studio/conversations/CNV5/inputs') {
      return {
        status: 202,
        data: {
          receipt: {
            conversationId: 'CNV5',
            turnId: 'TURN5',
            inputId: 'IN5',
            route: 'task',
            state: 'accepted',
            intent: 'plan',
            target: { kind: 'engine', id: 'eng-pi', version: 1 },
            projectIds: ['PRJ1'],
          },
        },
      }
    }
    return { status: 404, error: { code: 'RESOURCE_NOT_FOUND', message: 'not found' } }
  })
  t.after(() => mock.close())

  const result = await runCli([
    'task',
    '--conversation',
    'CNV5',
    '--project',
    'PRJ1',
    '--target',
    'engine:eng-pi@1',
    '--intent',
    'plan',
    '--body',
    'plan it',
    '--json',
    '--base-url',
    mock.url,
  ])
  assert.equal(result.code, 0, result.stderr)
  const post = mock.requests.find(
    (request) => request.method === 'POST' && request.path === '/api/v1/studio/conversations/CNV5/inputs',
  )
  assert.equal(post.body.expectedConversationRevision, 3)
  assert.equal(post.body.input.route, 'task')
  assert.equal(post.body.input.intent, 'plan')
  assert.ok(!mock.requests.some((request) => request.path === '/api/v1/studio/targets'))
})

test('approvals list/decide/authorize/resolve use real API paths and fields', async (t) => {
  const mock = await startMockServer((request) => {
    if (request.method === 'GET' && request.path === '/api/v1/approvals') {
      return {
        data: {
          items: [
            {
              id: 'APR1',
              state: 'pending',
              risk: 'high',
              projectCode: 'DEMO',
              triggerType: 'lockRelease',
              title: '释放锁',
            },
          ],
          pendingCount: 1,
        },
      }
    }
    if (request.method === 'POST' && request.path === '/api/v1/approvals/APR1/decide') {
      return { data: { approval: { id: 'APR1', state: request.body.decision } } }
    }
    if (request.method === 'GET' && request.path === '/api/v1/conversations/CNV1') {
      return {
        data: {
          conversation: { id: 'CNV1', revision: 5 },
          plan: {
            id: 'PLAN1',
            version: 2,
            state: 'proposed',
            digest: 'abcdef0123456789abcdef',
            authorized: false,
          },
        },
      }
    }
    if (request.method === 'GET' && request.path === '/api/v1/conversations/CNV2') {
      return { data: { conversation: { id: 'CNV2', revision: 4 }, plan: null } }
    }
    if (request.method === 'POST' && request.path.startsWith('/api/v1/conversations/')) {
      return { data: { ok: true } }
    }
    return { status: 404, error: { code: 'RESOURCE_NOT_FOUND', message: 'not found' } }
  })
  t.after(() => mock.close())

  const list = await runCli([
    'approvals',
    'list',
    '--state',
    'pending',
    '--mission',
    'M1',
    '--json',
    '--base-url',
    mock.url,
  ])
  assert.equal(list.code, 0, list.stderr)
  const listRequest = mock.requests.find((request) => request.path === '/api/v1/approvals')
  assert.deepEqual(listRequest.query, { state: 'pending', missionId: 'M1' })
  assert.equal(parseJson(list.stdout).data.pendingCount, 1)

  const decide = await runCli([
    'approvals',
    'decide',
    'APR1',
    '--decision',
    'approved',
    '--note',
    'ok',
    '--json',
    '--base-url',
    mock.url,
  ])
  assert.equal(decide.code, 0, decide.stderr)
  const decideRequest = mock.requests.find((request) => request.path === '/api/v1/approvals/APR1/decide')
  assert.deepEqual(decideRequest.body, { decision: 'approved', note: 'ok' })
  assert.ok(decideRequest.headers['idempotency-key'])
  assert.equal(parseJson(decide.stdout).data.approval.state, 'approved')

  const authorize = await runCli([
    'approvals',
    'authorize',
    '--conversation',
    'CNV1',
    '--json',
    '--base-url',
    mock.url,
  ])
  assert.equal(authorize.code, 0, authorize.stderr)
  const authorizeRequest = mock.requests.find(
    (request) =>
      request.method === 'POST' && request.path === '/api/v1/conversations/CNV1/actions',
  )
  assert.deepEqual(authorizeRequest.body, {
    action: 'authorize',
    digest: 'abcdef0123456789abcdef',
    planId: 'PLAN1',
    planVersion: 2,
    expectedConversationRevision: 5,
  })
  assert.ok(authorizeRequest.headers['idempotency-key'])

  const noPlan = await runCli([
    'approvals',
    'authorize',
    '--conversation',
    'CNV2',
    '--json',
    '--base-url',
    mock.url,
  ])
  assert.equal(noPlan.code, 1)
  assert.equal(parseJson(noPlan.stderr).error.code, 'PLAN_NOT_FOUND')

  const resolve = await runCli([
    'approvals',
    'resolve',
    '--conversation',
    'CNV2',
    '--kind',
    'approval',
    '--target',
    'APR9',
    '--resolution',
    '批准',
    '--json',
    '--base-url',
    mock.url,
  ])
  assert.equal(resolve.code, 0, resolve.stderr)
  const resolveRequest = mock.requests.find(
    (request) =>
      request.method === 'POST' && request.path === '/api/v1/conversations/CNV2/actions',
  )
  assert.deepEqual(resolveRequest.body, {
    action: 'decide',
    kind: 'approval',
    targetId: 'APR9',
    resolution: '批准',
    expectedConversationRevision: 4,
  })
})

test('worktrees and git read-only commands redact paths and auto-select single project', async (t) => {
  const mock = await startMockServer((request) => {
    if (request.method === 'GET' && request.path === '/api/v1/conversations/CNV1') {
      return {
        data: {
          conversation: { id: 'CNV1' },
          members: [{ projectId: 'PRJ1', projectCode: 'DEMO' }],
          bindings: [
            {
              projectId: 'PRJ1',
              harness: 'PI',
              branch: 'feat',
              worktreePath: 'C:\\Users\\alice\\wt\\feat',
              state: 'active',
              headCommit: 'abcdef1234567890',
            },
          ],
          attempts: [
            {
              id: 'ATT1',
              projectId: 'PRJ1',
              harness: 'PI',
              worktree: 'C:\\Users\\alice\\wt\\feat',
              outcome: 'pending',
              headCommit: 'abcdef1234567890',
            },
          ],
        },
      }
    }
    if (request.method === 'GET' && request.path === '/api/v1/studio/ssh-hosts/H1/git/worktrees') {
      return {
        data: {
          ok: true,
          items: [
            {
              path: '/home/bob/repo',
              branch: 'main',
              head: '1234567890abcdef',
              bare: false,
              detached: false,
              locked: false,
              prunable: false,
            },
          ],
          stderr: '',
          stdout: '',
        },
      }
    }
    if (request.method === 'GET' && request.path === '/api/v1/studio/conversations/CNV1/git/status') {
      return {
        data: {
          branch: 'main',
          head: 'abcdef1234567890',
          indexDigest: 'idx',
          clean: false,
          dirty: true,
          files: [{ path: 'src/a.ts', status: 'M' }],
        },
      }
    }
    if (request.method === 'GET' && request.path === '/api/v1/studio/conversations/CNV1/git/history') {
      return {
        data: {
          branch: 'main',
          head: 'abcdef1234567890',
          commits: [
            {
              hash: 'abcdef1234567890',
              author: 'Alice',
              time: '2026-01-01T00:00:00Z',
              subject: 'init',
            },
          ],
        },
      }
    }
    return { status: 404, error: { code: 'RESOURCE_NOT_FOUND', message: 'not found' } }
  })
  t.after(() => mock.close())

  const worktreesJson = await runCli([
    'worktrees',
    '--conversation',
    'CNV1',
    '--json',
    '--base-url',
    mock.url,
  ])
  assert.equal(worktreesJson.code, 0, worktreesJson.stderr)
  const worktreesPayload = parseJson(worktreesJson.stdout)
  assert.equal(worktreesPayload.data.bindings[0].worktreePath, '…/feat')
  assert.equal(worktreesPayload.data.attempts[0].worktree, '…/feat')
  assert.ok(!worktreesJson.stdout.includes('alice'))

  const worktreesHuman = await runCli([
    'worktrees',
    '--conversation',
    'CNV1',
    '--base-url',
    mock.url,
  ])
  assert.equal(worktreesHuman.code, 0, worktreesHuman.stderr)
  assert.match(worktreesHuman.stdout, /DEMO/)
  assert.match(worktreesHuman.stdout, /feat/)
  assert.ok(!worktreesHuman.stdout.includes('alice'))

  const sshWorktrees = await runCli([
    'worktrees',
    '--ssh-host',
    'H1',
    '--root',
    '/srv/repo',
    '--path',
    '.',
    '--json',
    '--base-url',
    mock.url,
  ])
  assert.equal(sshWorktrees.code, 0, sshWorktrees.stderr)
  const sshRequest = mock.requests.find(
    (request) => request.path === '/api/v1/studio/ssh-hosts/H1/git/worktrees',
  )
  assert.deepEqual(sshRequest.query, { root: '/srv/repo', path: '.' })
  assert.equal(parseJson(sshWorktrees.stdout).data.items[0].path, '…/repo')
  assert.ok(!sshWorktrees.stdout.includes('bob'))

  const gitStatus = await runCli([
    'git',
    'status',
    '--conversation',
    'CNV1',
    '--json',
    '--base-url',
    mock.url,
  ])
  assert.equal(gitStatus.code, 0, gitStatus.stderr)
  const statusRequest = mock.requests.find(
    (request) => request.path === '/api/v1/studio/conversations/CNV1/git/status',
  )
  assert.equal(statusRequest.query.projectId, 'PRJ1')
  assert.equal(parseJson(gitStatus.stdout).data.branch, 'main')

  const gitStatusHuman = await runCli([
    'git',
    'status',
    '--conversation',
    'CNV1',
    '--base-url',
    mock.url,
  ])
  assert.equal(gitStatusHuman.code, 0, gitStatusHuman.stderr)
  assert.match(gitStatusHuman.stdout, /src\/a\.ts/)

  const gitHistory = await runCli([
    'git',
    'history',
    '--conversation',
    'CNV1',
    '--project',
    'PRJ1',
    '--limit',
    '5',
    '--json',
    '--base-url',
    mock.url,
  ])
  assert.equal(gitHistory.code, 0, gitHistory.stderr)
  const historyRequest = mock.requests.find(
    (request) => request.path === '/api/v1/studio/conversations/CNV1/git/history',
  )
  assert.deepEqual(historyRequest.query, { projectId: 'PRJ1', limit: '5' })
  assert.equal(parseJson(gitHistory.stdout).data.commits[0].subject, 'init')
})

test('conversations, automations list and project-actions read', async (t) => {
  const mock = await startMockServer((request) => {
    if (request.method === 'GET' && request.path === '/api/v1/conversations') {
      return {
        data: {
          items: [
            {
              conversation: { id: 'CNV1', title: '测试会话', state: 'active' },
              primaryProjectCode: 'DEMO',
              memberCount: 1,
              lastItemPreview: 'hello',
            },
          ],
          nextCursor: null,
        },
      }
    }
    if (request.method === 'GET' && request.path === '/api/v1/conversations/CNV1') {
      return {
        data: {
          conversation: {
            id: 'CNV1',
            title: '测试会话',
            state: 'active',
            revision: 2,
            kind: 'solo',
          },
          phaseLabel: '直接对话',
          members: [{ projectId: 'PRJ1', projectCode: 'DEMO', displayName: 'Demo' }],
          studio: {
            latestGeneration: { id: 'GEN1', state: 'completed' },
            activeGeneration: null,
            pendingReasons: [],
          },
          plan: {
            id: 'PLAN1',
            version: 1,
            state: 'proposed',
            digest: 'abcdef0123456789abcdef',
            authorized: false,
          },
          bindings: [],
          items: [{ seq: 1, sourceType: 'studio_user', body: '你好' }],
        },
      }
    }
    if (request.method === 'GET' && request.path === '/api/v1/studio/automations') {
      return {
        data: {
          items: [
            {
              id: 'AUT1',
              name: '每日简报',
              schedule: 'daily',
              at: '09:00',
              timeZone: 'Asia/Shanghai',
              enabled: true,
              nextRunAt: '2026-01-02T01:00:00Z',
              version: 2,
            },
          ],
          nextCursor: null,
        },
      }
    }
    if (
      request.method === 'GET' &&
      request.path === '/api/v1/studio/conversations/CNV1/project-actions/ACT1'
    ) {
      return {
        data: {
          actionId: 'ACT1',
          conversationId: 'CNV1',
          action: 'write_file',
          state: 'ready',
          revision: 1,
          scope: { projectId: 'PRJ1' },
          path: 'src/a.ts',
          branch: 'main',
          expectedHead: 'abcdef1234567890',
          headAfter: null,
          patchHash: 'hash1234567890',
          summary: '写入文件',
        },
      }
    }
    return { status: 404, error: { code: 'RESOURCE_NOT_FOUND', message: 'not found' } }
  })
  t.after(() => mock.close())

  const conversations = await runCli([
    'conversations',
    'list',
    '--limit',
    '5',
    '--json',
    '--base-url',
    mock.url,
  ])
  assert.equal(conversations.code, 0, conversations.stderr)
  const listRequest = mock.requests.find((request) => request.path === '/api/v1/conversations')
  assert.equal(listRequest.query.limit, '5')
  assert.equal(parseJson(conversations.stdout).data.items[0].conversation.id, 'CNV1')

  const show = await runCli([
    'conversations',
    'show',
    'CNV1',
    '--base-url',
    mock.url,
  ])
  assert.equal(show.code, 0, show.stderr)
  assert.match(show.stdout, /测试会话/)
  assert.match(show.stdout, /方案: PLAN1 v1/)
  assert.match(show.stdout, /#1 studio_user: 你好/)

  const automations = await runCli([
    'automations',
    'list',
    '--limit',
    '10',
    '--json',
    '--base-url',
    mock.url,
  ])
  assert.equal(automations.code, 0, automations.stderr)
  const automationsRequest = mock.requests.find(
    (request) => request.path === '/api/v1/studio/automations',
  )
  assert.equal(automationsRequest.query.limit, '10')
  assert.equal(parseJson(automations.stdout).data.items[0].id, 'AUT1')

  const automationsHuman = await runCli(['automations', 'list', '--base-url', mock.url])
  assert.equal(automationsHuman.code, 0, automationsHuman.stderr)
  assert.match(automationsHuman.stdout, /每日简报/)

  const automationsWrite = await runCli(['automations', 'add'])
  assert.equal(automationsWrite.code, 2)
  assert.match(automationsWrite.stderr, /只读/)

  const action = await runCli([
    'project-actions',
    'read',
    '--conversation',
    'CNV1',
    '--action',
    'ACT1',
    '--json',
    '--base-url',
    mock.url,
  ])
  assert.equal(action.code, 0, action.stderr)
  assert.equal(parseJson(action.stdout).data.actionId, 'ACT1')

  const actionHuman = await runCli([
    'project-actions',
    'read',
    '--conversation',
    'CNV1',
    '--action',
    'ACT1',
    '--base-url',
    mock.url,
  ])
  assert.equal(actionHuman.code, 0, actionHuman.stderr)
  assert.match(actionHuman.stdout, /ACT1/)
  assert.match(actionHuman.stdout, /write_file/)
})

test('session-permission show/set/default use real API paths and validate modes', async (t) => {
  const token = 'session-permission-secret-token'
  const mock = await startMockServer((request) => {
    if (request.method === 'GET' && request.path === '/api/v1/conversations/CNV1') {
      return {
        data: {
          conversation: { id: 'CNV1' },
          studio: {
            sessionPermission: {
              mode: 'accept_edits',
              updatedAt: '2026-12-25T00:00:00Z',
              activeMode: 'ask',
              appliesToNextTurn: true,
            },
          },
        },
      }
    }
    if (request.method === 'GET' && request.path === '/api/v1/conversations/CNVLEGACY') {
      return { data: { conversation: { id: 'CNVLEGACY' }, studio: {} } }
    }
    if (request.method === 'GET' && request.path === '/api/v1/conversations/CNVNULL') {
      return { data: { conversation: { id: 'CNVNULL' }, studio: { sessionPermission: null } } }
    }
    if (request.method === 'GET' && request.path === '/api/v1/conversations/CNVFULL') {
      return {
        data: {
          conversation: { id: 'CNVFULL' },
          studio: {
            sessionPermission: {
              mode: 'full_access',
              updatedAt: '2026-12-25T00:00:00Z',
              activeMode: null,
              appliesToNextTurn: false,
            },
          },
        },
      }
    }
    if (
      request.method === 'PATCH' &&
      request.path === '/api/v1/studio/conversations/CNV1/session-permission'
    ) {
      return {
        data: {
          sessionPermission: {
            mode: request.body.mode,
            updatedAt: '2026-12-25T00:01:00Z',
            activeMode: 'accept_edits',
            appliesToNextTurn: request.body.mode !== 'accept_edits',
          },
        },
      }
    }
    if (request.method === 'GET' && request.path === '/api/v1/studio/settings/session-permission') {
      return {
        data: {
          defaultSessionPermission: {
            mode: 'ask',
            updatedAt: null,
          },
        },
      }
    }
    if (request.method === 'PATCH' && request.path === '/api/v1/studio/settings/session-permission') {
      return {
        data: {
          defaultSessionPermission: {
            mode: request.body.mode,
            updatedAt: '2026-12-25T00:02:00Z',
          },
        },
      }
    }
    return { status: 404, error: { code: 'RESOURCE_NOT_FOUND', message: 'not found' } }
  })
  t.after(() => mock.close())

  const show = await runCli([
    'session-permission',
    'show',
    '--conversation',
    'CNV1',
    '--base-url',
    mock.url,
  ])
  assert.equal(show.code, 0, show.stderr)
  assert.match(show.stdout, /CNV1/)
  assert.match(show.stdout, /accept_edits/)
  assert.match(show.stdout, /接受编辑/)
  assert.match(show.stdout, /activeMode: ask/)
  assert.match(show.stdout, /下一轮/)
  assert.match(show.stdout, /2026-12-25T00:00:00Z/)

  const showJson = await runCli([
    'session-permission',
    'show',
    '--conversation',
    'CNV1',
    '--json',
    '--base-url',
    mock.url,
  ])
  assert.equal(showJson.code, 0, showJson.stderr)
  const showPayload = parseJson(showJson.stdout)
  assert.equal(showPayload.ok, true)
  assert.deepEqual(showPayload.data, {
    conversationId: 'CNV1',
    sessionPermission: {
      mode: 'accept_edits',
      updatedAt: '2026-12-25T00:00:00Z',
      activeMode: 'ask',
      appliesToNextTurn: true,
    },
  })

  const legacyJson = await runCli([
    'session-permission',
    'show',
    '--conversation',
    'CNVLEGACY',
    '--json',
    '--base-url',
    mock.url,
  ])
  assert.equal(legacyJson.code, 0, legacyJson.stderr)
  assert.deepEqual(parseJson(legacyJson.stdout).data, {
    conversationId: 'CNVLEGACY',
    sessionPermission: {
      mode: 'ask',
      updatedAt: null,
      activeMode: null,
      appliesToNextTurn: false,
    },
  })

  const legacyHuman = await runCli([
    'session-permission',
    'show',
    '--conversation',
    'CNVLEGACY',
    '--base-url',
    mock.url,
  ])
  assert.equal(legacyHuman.code, 0, legacyHuman.stderr)
  assert.match(legacyHuman.stdout, /未显式设置/)
  assert.match(legacyHuman.stdout, /询问批准/)

  const nullShow = await runCli([
    'session-permission',
    'show',
    '--conversation',
    'CNVNULL',
    '--json',
    '--base-url',
    mock.url,
  ])
  assert.equal(nullShow.code, 0, nullShow.stderr)
  assert.equal(parseJson(nullShow.stdout).data.sessionPermission.mode, 'ask')

  const fullShow = await runCli([
    'session-permission',
    'show',
    '--conversation',
    'CNVFULL',
    '--base-url',
    mock.url,
  ])
  assert.equal(fullShow.code, 0, fullShow.stderr)
  assert.match(fullShow.stdout, /完全访问/)
  assert.match(fullShow.stdout, /高风险/)
  assert.match(fullShow.stdout, /自动执行/)

  const set = await runCli([
    'session-permission',
    'set',
    '--conversation',
    'CNV1',
    '--mode',
    'approve_for_me',
    '--base-url',
    mock.url,
    '--token',
    token,
  ])
  assert.equal(set.code, 0, set.stderr)
  assert.match(set.stdout, /approve_for_me/)
  assert.match(set.stdout, /替我批准/)
  assert.match(set.stdout, /下一条消息生效/)

  const setJson = await runCli([
    'session-permission',
    'set',
    '--conversation',
    'CNV1',
    '--mode',
    'accept_edits',
    '--json',
    '--base-url',
    mock.url,
    '--token',
    token,
  ])
  assert.equal(setJson.code, 0, setJson.stderr)
  assert.deepEqual(parseJson(setJson.stdout).data, {
    conversationId: 'CNV1',
    sessionPermission: {
      mode: 'accept_edits',
      updatedAt: '2026-12-25T00:01:00Z',
      activeMode: 'accept_edits',
      appliesToNextTurn: false,
    },
  })

  const conversationPatches = mock.requests.filter(
    (request) =>
      request.method === 'PATCH' &&
      request.path === '/api/v1/studio/conversations/CNV1/session-permission',
  )
  assert.equal(conversationPatches.length, 2)
  assert.deepEqual(conversationPatches[0].body, { mode: 'approve_for_me' })
  assert.deepEqual(conversationPatches[1].body, { mode: 'accept_edits' })
  for (const patch of conversationPatches) {
    assert.ok(patch.headers['idempotency-key'])
    assert.ok(!patch.headers['idempotency-key'].includes(token))
    assert.equal(patch.headers.authorization, `Bearer ${token}`)
  }
  assert.notEqual(
    conversationPatches[0].headers['idempotency-key'],
    conversationPatches[1].headers['idempotency-key'],
  )

  const requestsBeforeInvalid = mock.requests.length
  const badMode = await runCli([
    'session-permission',
    'set',
    '--conversation',
    'CNV1',
    '--mode',
    'yolo',
    '--json',
  ])
  assert.equal(badMode.code, 2)
  assert.equal(parseJson(badMode.stderr).error.code, 'USAGE')
  assert.match(parseJson(badMode.stderr).error.message, /--mode/)

  const missingConversation = await runCli(['session-permission', 'set', '--mode', 'ask'])
  assert.equal(missingConversation.code, 2)
  assert.match(missingConversation.stderr, /--conversation/)

  const missingMode = await runCli([
    'session-permission',
    'set',
    '--conversation',
    'CNV1',
  ])
  assert.equal(missingMode.code, 2)
  assert.match(missingMode.stderr, /--mode/)

  const missingSub = await runCli(['session-permission'])
  assert.equal(missingSub.code, 2)
  const unknownSub = await runCli(['session-permission', 'bogus'])
  assert.equal(unknownSub.code, 2)
  assert.match(unknownSub.stderr, /未知 session-permission 子命令/)
  assert.equal(mock.requests.length, requestsBeforeInvalid)

  const defaultShow = await runCli([
    'session-permission',
    'default',
    'show',
    '--base-url',
    mock.url,
  ])
  assert.equal(defaultShow.code, 0, defaultShow.stderr)
  assert.match(defaultShow.stdout, /询问批准/)
  assert.match(defaultShow.stdout, /仅影响新建会话，已有会话保持各自权限/)

  const defaultShowJson = await runCli([
    'session-permission',
    'default',
    'show',
    '--json',
    '--base-url',
    mock.url,
  ])
  assert.equal(defaultShowJson.code, 0, defaultShowJson.stderr)
  assert.deepEqual(parseJson(defaultShowJson.stdout).data, {
    defaultSessionPermission: { mode: 'ask', updatedAt: null },
  })

  const defaultCompatShow = await runCli([
    'session-permission',
    'default',
    '--json',
    '--base-url',
    mock.url,
  ])
  assert.equal(defaultCompatShow.code, 0, defaultCompatShow.stderr)
  assert.deepEqual(parseJson(defaultCompatShow.stdout).data, {
    defaultSessionPermission: { mode: 'ask', updatedAt: null },
  })

  const defaultSet = await runCli([
    'session-permission',
    'default',
    'set',
    '--mode',
    'full_access',
    '--base-url',
    mock.url,
    '--token',
    token,
  ])
  assert.equal(defaultSet.code, 0, defaultSet.stderr)
  assert.match(defaultSet.stdout, /完全访问/)
  assert.match(defaultSet.stdout, /高风险/)
  assert.match(defaultSet.stdout, /自动执行/)
  assert.match(defaultSet.stdout, /仅影响新建会话，已有会话保持各自权限/)

  const defaultSetJson = await runCli([
    'session-permission',
    'default',
    '--mode',
    'accept_edits',
    '--json',
    '--base-url',
    mock.url,
  ])
  assert.equal(defaultSetJson.code, 0, defaultSetJson.stderr)
  assert.deepEqual(parseJson(defaultSetJson.stdout).data, {
    defaultSessionPermission: { mode: 'accept_edits', updatedAt: '2026-12-25T00:02:00Z' },
  })

  const defaultPatches = mock.requests.filter(
    (request) =>
      request.method === 'PATCH' &&
      request.path === '/api/v1/studio/settings/session-permission',
  )
  assert.equal(defaultPatches.length, 2)
  assert.deepEqual(defaultPatches[0].body, { mode: 'full_access' })
  assert.deepEqual(defaultPatches[1].body, { mode: 'accept_edits' })
  for (const patch of defaultPatches) {
    assert.ok(patch.headers['idempotency-key'])
    assert.ok(!patch.headers['idempotency-key'].includes(token))
  }
  assert.equal(defaultPatches[0].headers.authorization, `Bearer ${token}`)
  assert.notEqual(
    defaultPatches[0].headers['idempotency-key'],
    defaultPatches[1].headers['idempotency-key'],
  )

  const badDefaultMode = await runCli([
    'session-permission',
    'default',
    'set',
    '--mode',
    'nope',
    '--json',
  ])
  assert.equal(badDefaultMode.code, 2)
  assert.match(parseJson(badDefaultMode.stderr).error.message, /--mode/)
  assert.equal(
    mock.requests.filter(
      (request) =>
        request.method === 'PATCH' &&
        request.path === '/api/v1/studio/settings/session-permission',
    ).length,
    2,
  )
})

test('tool-approvals list/approve/deny use real API paths, redact previews and handle errors', async (t) => {
  const token = 'tool-approval-secret-token'
  let emptyList = false
  const mock = await startMockServer((request) => {
    if (request.method === 'GET' && request.path === '/api/v1/studio/tool-approvals') {
      if (emptyList) return { data: { items: [], total: 0 } }
      return {
        data: {
          items: [
            {
              callId: 'CALL1',
              conversationId: 'CNV1',
              conversationTitle: '修复登录',
              tool: 'bash',
              name: 'shell',
              title: '运行测试',
              category: 'execute',
              state: 'awaiting_approval',
              permissionMode: 'ask',
              approvalRequired: true,
              summary: '运行 npm test',
              argsPreview: `cwd=C:\\Users\\alice\\secret\\proj token=${token}\n${'x'.repeat(300)}`,
              generationId: 'GEN1',
              createdAt: '2026-12-25T00:00:00Z',
              expiresAt: '2026-12-25T01:00:00Z',
            },
          ],
          total: 1,
        },
      }
    }
    if (request.method === 'POST') {
      const match =
        /^\/api\/v1\/studio\/tool-approvals\/([^/]+)\/decision$/.exec(request.path) ??
        /^\/api\/v1\/studio\/conversations\/([^/]+)\/tool-calls\/([^/]+)\/decision$/.exec(
          request.path,
        )
      if (match) {
        const callId = match[2] ?? match[1]
        if (callId === 'CALL404') {
          return {
            status: 404,
            error: {
              code: 'TOOL_CALL_NOT_FOUND',
              message: `未找到工具调用 CALL404 token=${token} path=C:\\Users\\alice\\secret\\proj`,
              details: { callId: 'CALL404' },
            },
          }
        }
        if (callId === 'CALL409') {
          return {
            status: 409,
            error: {
              code: 'TOOL_CALL_STATE_CONFLICT',
              message: '工具调用已处理，无法再次决策',
              details: { state: 'completed' },
            },
          }
        }
        if (callId === 'CALL403') {
          return {
            status: 403,
            error: { code: 'FORBIDDEN', message: '仅 operator 可执行工具审批决策' },
          }
        }
        const decision = request.body?.decision
        return {
          data: {
            toolCall: {
              id: callId,
              state: decision === 'approve' ? 'running' : 'denied',
              decision: decision === 'approve' ? 'approved' : 'denied',
            },
          },
        }
      }
    }
    return { status: 404, error: { code: 'RESOURCE_NOT_FOUND', message: 'not found' } }
  })
  t.after(() => mock.close())

  const listJson = await runCli([
    'tool-approvals',
    'list',
    '--json',
    '--base-url',
    mock.url,
    '--token',
    token,
  ])
  assert.equal(listJson.code, 0, listJson.stderr)
  const listPayload = parseJson(listJson.stdout)
  assert.equal(listPayload.ok, true)
  assert.equal(listPayload.data.total, 1)
  assert.equal(listPayload.data.items.length, 1)
  assert.equal(listPayload.data.items[0].callId, 'CALL1')
  assert.equal(listPayload.data.items[0].argsPreview.includes(token), false)
  assert.ok(listPayload.data.items[0].argsPreview.includes('***'))
  assert.ok(listJson.stdout.includes('…/proj'))
  assert.ok(!listJson.stdout.includes(token))
  assert.ok(!listJson.stdout.includes('alice'))

  const listHuman = await runCli([
    'tool-approvals',
    'list',
    '--base-url',
    mock.url,
    '--token',
    token,
  ])
  assert.equal(listHuman.code, 0, listHuman.stderr)
  assert.match(listHuman.stdout, /CALL1/)
  assert.match(listHuman.stdout, /修复登录/)
  assert.match(listHuman.stdout, /运行测试/)
  assert.match(listHuman.stdout, /bash/)
  assert.match(listHuman.stdout, /execute/)
  assert.match(listHuman.stdout, /ask/)
  assert.match(listHuman.stdout, /运行 npm test/)
  assert.match(listHuman.stdout, /…\/proj/)
  assert.ok(!listHuman.stdout.includes(token))
  assert.ok(!listHuman.stdout.includes('alice'))
  assert.ok(!listHuman.stdout.includes('x'.repeat(120)))
  const listRow = listHuman.stdout.split('\n').find((line) => line.includes('CALL1'))
  assert.ok(listRow)
  assert.ok(listRow.includes('…'))

  emptyList = true
  const emptyHuman = await runCli(['tool-approvals', 'list', '--base-url', mock.url])
  assert.equal(emptyHuman.code, 0, emptyHuman.stderr)
  assert.match(emptyHuman.stdout, /暂无待审批/)
  emptyList = false

  const approveGlobal = await runCli([
    'tool-approvals',
    'approve',
    'CALL1',
    '--base-url',
    mock.url,
  ])
  assert.equal(approveGlobal.code, 0, approveGlobal.stderr)
  assert.match(approveGlobal.stdout, /已批准工具调用 CALL1/)
  assert.match(approveGlobal.stdout, /状态: running/)

  const approveScoped = await runCli([
    'tool-approvals',
    'approve',
    'CALL2',
    '--conversation',
    'CNV2',
    '--reason',
    '  允许执行  ',
    '--json',
    '--base-url',
    mock.url,
  ])
  assert.equal(approveScoped.code, 0, approveScoped.stderr)
  assert.deepEqual(parseJson(approveScoped.stdout).data, {
    toolCall: { id: 'CALL2', state: 'running', decision: 'approved' },
  })

  const denyGlobal = await runCli([
    'tool-approvals',
    'deny',
    'CALL3',
    '--reason',
    '   ',
    '--base-url',
    mock.url,
  ])
  assert.equal(denyGlobal.code, 0, denyGlobal.stderr)
  assert.match(denyGlobal.stdout, /已拒绝工具调用 CALL3/)
  assert.match(denyGlobal.stdout, /状态: denied/)

  const denyScoped = await runCli([
    'tool-approvals',
    'deny',
    'CALL4',
    '--conversation',
    'CNV3',
    '--reason',
    '太危险，不执行',
    '--json',
    '--base-url',
    mock.url,
  ])
  assert.equal(denyScoped.code, 0, denyScoped.stderr)
  assert.deepEqual(parseJson(denyScoped.stdout).data, {
    toolCall: { id: 'CALL4', state: 'denied', decision: 'denied' },
  })

  const maxReason = await runCli([
    'tool-approvals',
    'approve',
    'CALL5',
    '--reason',
    'r'.repeat(500),
    '--json',
    '--base-url',
    mock.url,
  ])
  assert.equal(maxReason.code, 0, maxReason.stderr)

  const approveGlobalReq = mock.requests.find(
    (request) =>
      request.method === 'POST' &&
      request.path === '/api/v1/studio/tool-approvals/CALL1/decision',
  )
  assert.ok(approveGlobalReq)
  assert.deepEqual(approveGlobalReq.body, { decision: 'approve' })
  assert.ok(approveGlobalReq.headers['idempotency-key'])

  const approveScopedReq = mock.requests.find(
    (request) =>
      request.method === 'POST' &&
      request.path === '/api/v1/studio/conversations/CNV2/tool-calls/CALL2/decision',
  )
  assert.ok(approveScopedReq)
  assert.deepEqual(approveScopedReq.body, { decision: 'approve', reason: '允许执行' })
  assert.ok(approveScopedReq.headers['idempotency-key'])
  assert.ok(!mock.requests.some((request) => request.path.includes('/tool-approvals/CALL2/')))

  const denyGlobalReq = mock.requests.find(
    (request) =>
      request.method === 'POST' &&
      request.path === '/api/v1/studio/tool-approvals/CALL3/decision',
  )
  assert.ok(denyGlobalReq)
  assert.deepEqual(denyGlobalReq.body, { decision: 'deny' })
  assert.ok(denyGlobalReq.headers['idempotency-key'])

  const denyScopedReq = mock.requests.find(
    (request) =>
      request.method === 'POST' &&
      request.path === '/api/v1/studio/conversations/CNV3/tool-calls/CALL4/decision',
  )
  assert.ok(denyScopedReq)
  assert.deepEqual(denyScopedReq.body, { decision: 'deny', reason: '太危险，不执行' })
  assert.ok(denyScopedReq.headers['idempotency-key'])

  const maxReasonReq = mock.requests.find(
    (request) =>
      request.method === 'POST' &&
      request.path === '/api/v1/studio/tool-approvals/CALL5/decision',
  )
  assert.ok(maxReasonReq)
  assert.equal(maxReasonReq.body.reason.length, 500)

  const decisionRequests = mock.requests.filter(
    (request) => request.method === 'POST' && request.path.endsWith('/decision'),
  )
  assert.equal(decisionRequests.length, 5)
  assert.equal(
    new Set(decisionRequests.map((request) => request.headers['idempotency-key'])).size,
    5,
  )

  const requestsBeforeUsageErrors = mock.requests.length
  const missingCallId = await runCli(['tool-approvals', 'approve', '--json'])
  assert.equal(missingCallId.code, 2)
  assert.match(parseJson(missingCallId.stderr).error.message, /callId/)

  const missingSub = await runCli(['tool-approvals'])
  assert.equal(missingSub.code, 2)
  const unknownSub = await runCli(['tool-approvals', 'bogus'])
  assert.equal(unknownSub.code, 2)
  assert.match(unknownSub.stderr, /未知 tool-approvals 子命令/)

  const extraArg = await runCli(['tool-approvals', 'approve', 'CALL1', 'EXTRA'])
  assert.equal(extraArg.code, 2)

  const badFlag = await runCli(['tool-approvals', 'list', '--foo', 'bar'])
  assert.equal(badFlag.code, 2)
  assert.match(badFlag.stderr, /未知选项 --foo/)

  const tooLongReason = await runCli([
    'tool-approvals',
    'deny',
    'CALL1',
    '--reason',
    'x'.repeat(501),
    '--json',
  ])
  assert.equal(tooLongReason.code, 2)
  assert.match(parseJson(tooLongReason.stderr).error.message, /500/)
  assert.equal(mock.requests.length, requestsBeforeUsageErrors)

  const notFound = await runCli([
    'tool-approvals',
    'approve',
    'CALL404',
    '--json',
    '--base-url',
    mock.url,
    '--token',
    token,
  ])
  assert.equal(notFound.code, 1)
  const notFoundPayload = parseJson(notFound.stderr)
  assert.equal(notFoundPayload.ok, false)
  assert.equal(notFoundPayload.error.code, 'TOOL_CALL_NOT_FOUND')
  assert.equal(notFoundPayload.error.status, 404)
  assert.match(notFoundPayload.error.message, /未找到工具调用 CALL404/)
  assert.ok(notFoundPayload.error.message.includes('***'))
  assert.ok(!notFound.stderr.includes(token))
  assert.ok(!notFound.stderr.includes('alice'))
  assert.ok(!notFound.stderr.includes('C:\\'))

  const conflict = await runCli([
    'tool-approvals',
    'deny',
    'CALL409',
    '--base-url',
    mock.url,
  ])
  assert.equal(conflict.code, 1)
  assert.match(conflict.stderr, /错误\[TOOL_CALL_STATE_CONFLICT\]: 工具调用已处理，无法再次决策/)
  assert.match(conflict.stderr, /HTTP 409/)

  const forbidden = await runCli([
    'tool-approvals',
    'approve',
    'CALL403',
    '--json',
    '--base-url',
    mock.url,
  ])
  assert.equal(forbidden.code, 1)
  const forbiddenPayload = parseJson(forbidden.stderr)
  assert.equal(forbiddenPayload.error.code, 'FORBIDDEN')
  assert.equal(forbiddenPayload.error.status, 403)
  assert.match(forbiddenPayload.error.message, /operator/)
})
