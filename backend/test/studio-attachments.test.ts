import assert from 'node:assert/strict'
import test from 'node:test'
import { setTimeout as delay } from 'node:timers/promises'
import { validateTextAttachmentContent } from '../src/studio/attachments.js'
import { OPENCODE_GO_MODEL_ID } from '../src/studio/opencode-go-adapter.js'
import type { ReplyAdapter, ReplyAdapterRequest } from '../src/studio/reply-adapter.js'
import { StudioGenerationWorker } from '../src/studio/worker.js'
import { createTempGitRepo, createTestApp, makeTempDir } from './helper.js'

type TestInstance = Awaited<ReturnType<typeof createTestApp>>
type TestApp = TestInstance['app']

const FIXED_TARGET = { kind: 'model' as const, id: OPENCODE_GO_MODEL_ID, version: 1 }

function key(prefix: string): string {
  return `${prefix}-${Math.random().toString(36).slice(2)}`
}

function dataOf(response: { statusCode: number; body: string; json: () => any }): any {
  assert.ok(response.statusCode < 400, response.body)
  const body = response.json()
  assert.equal(body.ok, true, response.body)
  return body.data
}

function allowCatalogCliGate(context: { after: (fn: () => unknown) => void }): void {
  const previous = process.env.RELAY_OPENCODE_COMMAND
  process.env.RELAY_OPENCODE_COMMAND = process.execPath
  context.after(() => {
    if (previous === undefined) delete process.env.RELAY_OPENCODE_COMMAND
    else process.env.RELAY_OPENCODE_COMMAND = previous
  })
}

async function uploadRaw(
  app: TestApp,
  conversationId: string,
  filename: string,
  mime: string,
  bytes: Buffer,
): Promise<any> {
  const boundary = '----studio-attachment-boundary'
  const payload = Buffer.concat([
    Buffer.from(
      `--${boundary}\r\nContent-Disposition: form-data; name="conversationId"\r\n\r\n${conversationId}\r\n`,
    ),
    Buffer.from(
      `--${boundary}\r\nContent-Disposition: form-data; name="file"; filename="${filename}"\r\nContent-Type: ${mime}\r\n\r\n`,
    ),
    bytes,
    Buffer.from(`\r\n--${boundary}--\r\n`),
  ])
  return app.inject({
    method: 'POST',
    url: '/api/v1/attachments',
    headers: {
      'content-type': `multipart/form-data; boundary=${boundary}`,
      'idempotency-key': key('upload'),
    },
    payload,
  })
}

async function uploadOk(app: TestApp, conversationId: string, filename: string, mime: string, bytes: Buffer) {
  const response = await uploadRaw(app, conversationId, filename, mime, bytes)
  return dataOf(response).attachment
}

async function createEmptyConversation(app: TestApp, projectIds: string[] = []): Promise<any> {
  return dataOf(
    await app.inject({
      method: 'POST',
      url: '/api/v1/studio/conversations',
      headers: { 'idempotency-key': key('create') },
      payload: projectIds.length ? { projectIds } : {},
    }),
  ).conversation
}

async function submitInput(app: TestApp, conversationId: string, payload: Record<string, unknown>) {
  const response = await app.inject({
    method: 'POST',
    url: `/api/v1/studio/conversations/${conversationId}/inputs`,
    headers: { 'idempotency-key': key('input') },
    payload,
  })
  return { response, data: response.statusCode < 400 ? response.json().data : response.json() }
}

async function waitReceiptState(
  app: TestApp,
  conversationId: string,
  clientId: string,
  states: string[],
  timeoutMs = 15_000,
): Promise<any> {
  const deadline = Date.now() + timeoutMs
  let last = ''
  while (Date.now() < deadline) {
    const response = await app.inject({
      method: 'GET',
      url: `/api/v1/studio/conversations/${conversationId}/receipts?clientId=${encodeURIComponent(clientId)}`,
    })
    last = response.body
    if (response.statusCode === 200) {
      const data = response.json().data
      if (data.generation && states.includes(data.generation.state)) return data
    }
    await delay(25)
  }
  assert.fail(`Timed out waiting for ${states.join('/')}; last=${last}`)
}

function residueCounts(db: any): Record<string, number> {
  const tables = [
    'work_conversations',
    'studio_conversations',
    'missions',
    'mission_links',
    'work_conversation_items',
    'studio_turns',
    'studio_generations',
    'work_conversation_members',
  ]
  return Object.fromEntries(
    tables.map((table) => [
      table,
      Number((db.prepare(`SELECT COUNT(*) AS count FROM ${table}`).get() as { count: number }).count),
    ]),
  )
}

async function registerRepo(app: TestApp, root: string, code: string): Promise<{ id: string; code: string }> {
  const repo = createTempGitRepo(root, code.toLowerCase())
  return dataOf(
    await app.inject({
      method: 'POST',
      url: '/api/v1/projects',
      payload: { code, name: `${code} Repo`, path: repo, allowedHarnesses: ['PI'] },
    }),
  ).project
}

test('attachment text guard rejects NUL/invalid control bytes and accepts code text', () => {
  const ok = validateTextAttachmentContent(Buffer.from('SPEC-4410\nprint("ok")\n'))
  assert.equal(ok.ok, true)
  assert.match(ok.text ?? '', /SPEC-4410/)
  assert.equal(validateTextAttachmentContent(Buffer.from([0x61, 0x00, 0x62])).ok, false)
  assert.equal(validateTextAttachmentContent(Buffer.from([0xff, 0xfe, 0xfd])).ok, false)
  assert.equal(validateTextAttachmentContent(Buffer.from('a\u0001b')).ok, false)
})

test('first-input skill bindings validate in-transaction with version and project scope, failing without residue', async (context) => {
  const root = makeTempDir('relay-studio-first-skill-')
  const instance = await createTestApp(root)
  context.after(() => instance.close())
  const { app, services } = instance
  const db = services.db
  const projectA = await registerRepo(app, root, 'P1')
  const projectB = await registerRepo(app, root, 'P2')
  const scopedSkill = dataOf(
    await app.inject({
      method: 'POST',
      url: '/api/v1/studio/skills',
      headers: { 'idempotency-key': key('skill') },
      payload: {
        key: 'scoped-first',
        name: 'Scoped First',
        description: 'project scoped first input skill',
        body: 'SCOPED-BODY',
        projectId: projectA.id,
      },
    }),
  ).item

  const beforeInvalid = residueCounts(db)
  const badVersion = await app.inject({
    method: 'POST',
    url: '/api/v1/studio/conversations',
    headers: { 'idempotency-key': key('bad-version') },
    payload: {
      input: {
        clientId: key('client'),
        body: 'first with stale skill',
        target: { kind: 'model', id: 'mdl-chat', version: 1 },
        route: 'reply',
        projectIds: [],
        skillBindings: [{ id: 'SK-PLAN', key: 'plan', version: 99 }],
      },
    },
  })
  assert.equal(badVersion.statusCode, 409, badVersion.body)
  assert.equal(badVersion.json().error.code, 'SKILL_CHANGED')
  assert.equal(badVersion.json().error.details.reason, 'version_changed')
  assert.deepEqual(residueCounts(db), beforeInvalid, 'failed first-input binding must not leave rows')

  const badScope = await app.inject({
    method: 'POST',
    url: '/api/v1/studio/conversations',
    headers: { 'idempotency-key': key('bad-scope') },
    payload: {
      projectIds: [projectB.id],
      input: {
        clientId: key('client'),
        body: 'first with wrong project scope',
        target: { kind: 'model', id: 'mdl-chat', version: 1 },
        route: 'reply',
        projectIds: [],
        skillBindings: [{ id: scopedSkill.id, key: scopedSkill.key, version: scopedSkill.version }],
      },
    },
  })
  assert.equal(badScope.statusCode, 409, badScope.body)
  assert.equal(badScope.json().error.code, 'SKILL_CHANGED')
  assert.equal(badScope.json().error.details.reason, 'project_scope')
  assert.deepEqual(residueCounts(db), beforeInvalid, 'scope failure must not leave conversation or members')

  const accepted = await app.inject({
    method: 'POST',
    url: '/api/v1/studio/conversations',
    headers: { 'idempotency-key': key('valid-first') },
    payload: {
      projectIds: [projectA.id],
      input: {
        clientId: 'first-valid-client',
        body: '/scoped-first SCOPED-BODY\nfirst valid skill',
        target: { kind: 'model', id: 'mdl-chat', version: 1 },
        route: 'reply',
        projectIds: [],
        skillBindings: [{ id: scopedSkill.id, key: scopedSkill.key, version: scopedSkill.version }],
      },
    },
  })
  assert.equal(accepted.statusCode, 201, accepted.body)
  const acceptedData = dataOf(accepted)
  assert.ok(acceptedData.receipt?.generationId, 'valid first-input skill binding creates a reply turn')
  assert.equal(Number((db.prepare('SELECT COUNT(*) AS count FROM work_conversations').get() as any).count), beforeInvalid.work_conversations! + 1)
  assert.equal(Number((db.prepare('SELECT COUNT(*) AS count FROM studio_turns').get() as any).count), beforeInvalid.studio_turns! + 1)
})

test('attachment upload rejects executables and binary payloads while accepting text/code files', async (context) => {
  const root = makeTempDir('relay-studio-attachment-upload-')
  const instance = await createTestApp(root)
  context.after(() => instance.close())
  const { app } = instance
  const conversation = await createEmptyConversation(app)

  const exeByMime = await uploadRaw(app, conversation.id, 'blocked.exe', 'application/x-msdownload', Buffer.from('MZ'))
  assert.equal(exeByMime.statusCode, 409, exeByMime.body)
  assert.equal(exeByMime.json().error.code, 'ATTACHMENT_INVALID')

  const exeMasquerade = await uploadRaw(app, conversation.id, 'blocked.exe', 'text/plain', Buffer.from('hello'))
  assert.equal(exeMasquerade.statusCode, 409, exeMasquerade.body)
  assert.equal(exeMasquerade.json().error.code, 'ATTACHMENT_INVALID')
  assert.equal(exeMasquerade.json().error.details.reason, 'executable_file')

  const binaryText = await uploadRaw(app, conversation.id, 'binary.txt', 'text/plain', Buffer.from([0x61, 0x00, 0x62]))
  assert.equal(binaryText.statusCode, 409, binaryText.body)
  assert.equal(binaryText.json().error.code, 'ATTACHMENT_INVALID')

  const publicKey = await uploadOk(
    app,
    conversation.id,
    'feature.py',
    'text/plain',
    Buffer.from('FEATURE-ATTACH-CODE-9137\nprint("ok")\n', 'utf8'),
  )
  assert.equal(publicKey.state, 'ready')
  assert.equal(publicKey.mime, 'text/plain')
})

test('OpenCode Go inlines selected text attachments in current body only, never adapter attachments or later history', async (context) => {
  allowCatalogCliGate(context)
  const root = makeTempDir('relay-studio-attachment-inline-')
  const instance = await createTestApp(root)
  await instance.services.studio.worker.close()
  const requests: ReplyAdapterRequest[] = []
  const spy: ReplyAdapter = {
    name: 'opencode-go-attachment-spy',
    async generate(request, _signal, onDelta) {
      requests.push(request)
      const text = `ACK-${requests.length}`
      await onDelta(text)
      return {
        text,
        requestId: `spy-${requests.length}`,
        usage: {
          inputTokens: 10,
          outputTokens: 2,
          cachedInputTokens: 0,
          generationMs: 1,
          contextWindow: request.model.contextWindow ?? null,
          source: 'provider',
        },
      }
    },
  }
  const worker = new StudioGenerationWorker({
    db: instance.services.db,
    events: instance.services.events,
    journal: instance.services.studio.journal,
    opencodeGoAdapter: spy,
  })
  worker.start()
  context.after(async () => {
    await worker.close()
    await instance.close()
  })
  const { app, services } = instance
  const db = services.db
  const conversation = await createEmptyConversation(app)
  const feature = await uploadOk(
    app,
    conversation.id,
    'feature.py',
    'text/plain',
    Buffer.from('FEATURE-ATTACH-CODE-9137\nprint("ok")\n', 'utf8'),
  )

  const first = await submitInput(app, conversation.id, {
    expectedConversationRevision: 0,
    input: {
      clientId: 'inline-1',
      body: '请阅读附件并回复 ACK',
      target: FIXED_TARGET,
      route: 'reply',
      projectIds: [],
      attachmentIds: [feature.id],
    },
  })
  assert.equal(first.response.statusCode, 202, first.response.body)
  await waitReceiptState(app, conversation.id, 'inline-1', ['completed'])
  assert.equal(requests.length, 1)
  assert.equal(requests[0]!.attachments, undefined, 'text attachment must not go through adapter attachments')
  assert.match(requests[0]!.body, /FEATURE-ATTACH-CODE-9137/)
  assert.match(requests[0]!.body, /用户选择的文本\/代码附件/)
  assert.match(requests[0]!.body, /云端/)
  assert.match(requests[0]!.body, /filename="feature\.py"/)
  const storedUser = db
    .prepare("SELECT body FROM work_conversation_items WHERE work_conversation_id = ? AND source_type = 'studio_user' ORDER BY seq ASC LIMIT 1")
    .get(conversation.id) as { body: string }
  assert.equal(storedUser.body, '请阅读附件并回复 ACK', 'annotated attachment body must not be persisted on the timeline item')

  const second = await submitInput(app, conversation.id, {
    expectedConversationRevision: 1,
    input: {
      clientId: 'inline-2',
      body: 'FOLLOWUP-ONLY',
      target: FIXED_TARGET,
      route: 'reply',
      projectIds: [],
    },
  })
  assert.equal(second.response.statusCode, 202, second.response.body)
  await waitReceiptState(app, conversation.id, 'inline-2', ['completed'])
  assert.equal(requests.length, 2)
  const followup = requests[1]!
  assert.equal(followup.body, 'FOLLOWUP-ONLY')
  assert.ok(!followup.body.includes('FEATURE-ATTACH-CODE-9137'))
  assert.ok(!JSON.stringify(followup.history ?? []).includes('FEATURE-ATTACH-CODE-9137'), 'prior attachment text must not leak into history')
  assert.ok((followup.history ?? []).some((entry) => entry.role === 'assistant' && entry.text === 'ACK-1'))

  // Unsupported images and oversized text are rejected before any adapter call.
  const image = await uploadOk(
    app,
    conversation.id,
    'pixel.png',
    'image/png',
    Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=', 'base64'),
  )
  const imageRejected = await submitInput(app, conversation.id, {
    expectedConversationRevision: 2,
    input: {
      clientId: 'inline-img',
      body: '看图片',
      target: FIXED_TARGET,
      route: 'reply',
      projectIds: [],
      attachmentIds: [image.id],
    },
  })
  assert.equal(imageRejected.response.statusCode, 422, imageRejected.response.body)
  assert.equal(imageRejected.response.json().error.code, 'CAPABILITY_UNSUPPORTED')

  const huge = await uploadOk(app, conversation.id, 'huge.txt', 'text/plain', Buffer.alloc(128 * 1024 + 1, 0x61))
  const hugeRejected = await submitInput(app, conversation.id, {
    expectedConversationRevision: 2,
    input: {
      clientId: 'inline-huge',
      body: '大文本',
      target: FIXED_TARGET,
      route: 'reply',
      projectIds: [],
      attachmentIds: [huge.id],
    },
  })
  assert.equal(hugeRejected.response.statusCode, 422, hugeRejected.response.body)
  assert.equal(hugeRejected.response.json().error.code, 'CAPABILITY_UNSUPPORTED')
  assert.equal(requests.length, 2, 'rejected attachments must not invoke the adapter')
})

test('generation context refuses attachment storage keys outside the attachments directory', async (context) => {
  allowCatalogCliGate(context)
  const root = makeTempDir('relay-studio-attachment-path-')
  const instance = await createTestApp(root)
  await instance.services.studio.worker.close()
  const requests: ReplyAdapterRequest[] = []
  const spy: ReplyAdapter = {
    name: 'opencode-go-path-spy',
    async generate(request) {
      requests.push(request)
      return { text: 'SHOULD-NOT-HAPPEN' }
    },
  }
  const worker = new StudioGenerationWorker({
    db: instance.services.db,
    events: instance.services.events,
    journal: instance.services.studio.journal,
    opencodeGoAdapter: spy,
  })
  worker.start()
  context.after(async () => {
    await worker.close()
    await instance.close()
  })
  const { app, services } = instance
  const conversation = await createEmptyConversation(app)
  const uploaded = await uploadOk(app, conversation.id, 'safe.txt', 'text/plain', Buffer.from('SAFE'))
  const outsidePath = `${root}/outside-secret.txt`
  const fs = await import('node:fs')
  fs.writeFileSync(outsidePath, 'OUTSIDE-SECRET-MUST-NOT-READ')
  services.db.prepare('UPDATE attachments SET storage_key = ? WHERE id = ?').run('../outside-secret.txt', uploaded.id)

  const submitted = await submitInput(app, conversation.id, {
    expectedConversationRevision: 0,
    input: {
      clientId: 'path-1',
      body: '读取附件',
      target: FIXED_TARGET,
      route: 'reply',
      projectIds: [],
      attachmentIds: [uploaded.id],
    },
  })
  assert.equal(submitted.response.statusCode, 202, submitted.response.body)
  const failed = await waitReceiptState(app, conversation.id, 'path-1', ['failed'])
  assert.equal(failed.generation.error.code, 'ATTACHMENT_INVALID')
  assert.equal(requests.length, 0)
  assert.ok(!JSON.stringify(requests).includes('OUTSIDE-SECRET-MUST-NOT-READ'))
})
