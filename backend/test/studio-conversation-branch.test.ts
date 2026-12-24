import assert from 'node:assert/strict'
import path from 'node:path'
import test from 'node:test'
import { setTimeout as delay } from 'node:timers/promises'
import { createTempGitRepo, createTestApp, makeTempDir } from './helper.js'

type TestInstance = Awaited<ReturnType<typeof createTestApp>>
type TestApp = TestInstance['app']

const MODEL_TARGET = { kind: 'model', id: 'mdl-chat', version: 1 } as const
const AGENT_TARGET = { kind: 'agent', id: 'ag-qh', version: 1 } as const

function key(prefix: string): string {
  return `${prefix}-${Math.random().toString(36).slice(2)}`
}

function replyInput(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    clientId: key('branch-client'),
    body: '你好',
    target: { ...MODEL_TARGET },
    route: 'reply',
    projectIds: [],
    ...overrides,
  }
}

async function registerRepo(app: TestApp, root: string, code: string) {
  const repoPath = createTempGitRepo(root, code.toLowerCase())
  const response = await app.inject({
    method: 'POST',
    url: '/api/v1/projects',
    payload: {
      code,
      name: `${code} Repo`,
      path: repoPath,
      allowedHarnesses: ['PI'],
    },
  })
  assert.equal(response.statusCode, 201, response.body)
  const project = response.json().data.project as { id: string; code: string; name: string }
  return project
}

async function postConversation(
  app: TestApp,
  payload: Record<string, unknown>,
  idemKey = key('branch-create'),
) {
  const response = await app.inject({
    method: 'POST',
    url: '/api/v1/studio/conversations',
    headers: { 'idempotency-key': idemKey },
    payload,
  })
  assert.equal(response.statusCode, 201, response.body)
  return response.json().data as any
}

async function submitInput(
  app: TestApp,
  conversationId: string,
  payload: Record<string, unknown>,
  idemKey = key('branch-input'),
) {
  return app.inject({
    method: 'POST',
    url: `/api/v1/studio/conversations/${conversationId}/inputs`,
    headers: { 'idempotency-key': idemKey },
    payload,
  })
}

async function waitCompleted(
  app: TestApp,
  conversationId: string,
  clientId: string,
  timeoutMs = 15_000,
) {
  const deadline = Date.now() + timeoutMs
  let latest = ''
  while (Date.now() < deadline) {
    const response = await app.inject({
      method: 'GET',
      url: `/api/v1/studio/conversations/${conversationId}/receipts?clientId=${encodeURIComponent(clientId)}`,
    })
    latest = response.body
    if (response.statusCode === 200) {
      const data = response.json().data
      if (data?.generation?.state === 'completed') return data
    }
    await delay(25)
  }
  assert.fail(`Timed out waiting for completion; latest=${latest}`)
}

async function getProjection(app: TestApp, conversationId: string) {
  const response = await app.inject({
    method: 'GET',
    url: `/api/v1/conversations/${conversationId}`,
  })
  assert.equal(response.statusCode, 200, response.body)
  return response.json().data as any
}

async function postBranch(
  app: TestApp,
  conversationId: string,
  payload: Record<string, unknown>,
  idemKey = key('branch'),
) {
  return app.inject({
    method: 'POST',
    url: `/api/v1/studio/conversations/${conversationId}/branch`,
    headers: { 'idempotency-key': idemKey },
    payload,
  })
}

test('branch copies reply prefix from a user message and a reply without mutating the source', async context => {
  const root = makeTempDir('relay-studio-branch-reply-')
  const instance = await createTestApp(root)
  context.after(instance.close)
  const { app, services } = instance
  const project = await registerRepo(app, root, 'BRANCH1')

  const created = await postConversation(app, {
    title: '原始会话',
    projectIds: [project.id],
    input: replyInput({
      clientId: 'branch-turn-1',
      body: '第一问',
      projectIds: [project.id],
      reasoningEffort: 'medium',
    }),
  })
  const sourceId = created.conversation.id as string
  await waitCompleted(app, sourceId, 'branch-turn-1')

  const second = await submitInput(app, sourceId, {
    expectedConversationRevision: 1,
    input: replyInput({
      clientId: 'branch-turn-2',
      body: '第二问',
      projectIds: [project.id],
      context: { mode: 'thread' },
    }),
  })
  assert.equal(second.statusCode, 202, second.body)
  await waitCompleted(app, sourceId, 'branch-turn-2')

  const sourceProjection = await getProjection(app, sourceId)
  const sourceItems = sourceProjection.items as any[]
  const firstUser = sourceItems.find((item) => item.sourceType === 'studio_user' && item.body === '第一问')
  const firstReply = sourceItems.find(
    (item) => item.sourceType === 'studio_reply' && item.payload?.turnId === firstUser?.payload?.turnId,
  )
  const secondUser = sourceItems.find((item) => item.sourceType === 'studio_user' && item.body === '第二问')
  assert.ok(firstUser && firstReply && secondUser)
  const sourceBefore = JSON.stringify({
    conversation: sourceProjection.conversation,
    members: sourceProjection.members,
    items: sourceProjection.items,
    studio: sourceProjection.studio,
  })

  // Branch at the first user message: includes the user input, excludes its reply.
  const userBranchResponse = await postBranch(
    app,
    sourceId,
    { itemId: firstUser.id },
    'branch-user-key',
  )
  assert.equal(userBranchResponse.statusCode, 201, userBranchResponse.body)
  const userBranch = userBranchResponse.json().data
  const userBranchId = userBranch.conversation.id as string
  assert.notEqual(userBranchId, sourceId)
  assert.match(userBranchId, /^CNV/)
  assert.equal(userBranch.conversation.title, '原始会话 · 分支')
  assert.equal(userBranch.parentId, sourceId)
  assert.equal(userBranch.throughItemId, firstUser.id)
  assert.equal(userBranch.throughSeq, firstUser.seq)
  assert.deepEqual(
    userBranch.members.map((member: any) => member.projectId),
    [project.id],
  )
  assert.notEqual(userBranch.conversation.activeMissionId, sourceProjection.conversation.activeMissionId)

  const userBranchProjection = await getProjection(app, userBranchId)
  const userBranchItems = userBranchProjection.items as any[]
  assert.equal(userBranchItems.length, sourceItems.filter((item) => item.seq <= firstUser.seq).length)
  assert.ok(userBranchItems.some((item) => item.sourceType === 'studio_user' && item.body === '第一问'))
  assert.ok(!userBranchItems.some((item) => item.sourceType === 'studio_reply'))
  assert.ok(!userBranchItems.some((item) => item.body === '第二问'))
  const copiedUser = userBranchItems.find((item) => item.body === '第一问')
  assert.notEqual(copiedUser.id, firstUser.id)
  assert.notEqual(copiedUser.payload.turnId, firstUser.payload.turnId)
  assert.deepEqual(copiedUser.payload.target, firstUser.payload.target)
  assert.deepEqual(copiedUser.payload.projectIds, [project.id])
  assert.equal(copiedUser.payload.route, 'reply')
  assert.equal(copiedUser.payload.modelId, 'mdl-chat')
  assert.equal(userBranchProjection.studio.latestGeneration, null)
  assert.equal(userBranchProjection.studio.latestTurnId, copiedUser.payload.turnId)
  assert.equal(userBranchProjection.members.length, 1)
  assert.equal(userBranchProjection.members[0].projectId, project.id)
  assert.notEqual(userBranchProjection.conversation.activeMissionId, null)
  assert.ok(
    services.db
      .prepare('SELECT 1 AS ok FROM missions WHERE id = ?')
      .get(userBranchProjection.conversation.activeMissionId),
    'branch has its own mission row',
  )

  const listAfterUserBranch = await app.inject({ method: 'GET', url: '/api/v1/conversations' })
  assert.equal(listAfterUserBranch.statusCode, 200, listAfterUserBranch.body)
  const listedUserBranch = listAfterUserBranch
    .json()
    .data.items.find((item: any) => item.conversation.id === userBranchId)
  assert.ok(listedUserBranch, 'branch appears in conversation history list')
  assert.equal(listedUserBranch.studio.lastTargetName, '通用对话')
  assert.deepEqual(listedUserBranch.studio.projectCodes, [project.code])

  // The branch can send a new message using its copied history.
  const branchSend = await submitInput(app, userBranchId, {
    expectedConversationRevision: userBranchProjection.conversation.revision,
    input: replyInput({
      clientId: 'branch-followup',
      body: '分支继续问',
      projectIds: [project.id],
    }),
  })
  assert.equal(branchSend.statusCode, 202, branchSend.body)
  await waitCompleted(app, userBranchId, 'branch-followup')
  const branchAfterSend = await getProjection(app, userBranchId)
  assert.ok(
    branchAfterSend.items.some(
      (item: any) => item.sourceType === 'studio_reply' && item.payload.state === 'completed',
    ),
  )

  // Branch at the first assistant reply: includes the reply and its turn.
  const replyBranchResponse = await postBranch(
    app,
    sourceId,
    { itemId: firstReply.id },
    'branch-reply-key',
  )
  assert.equal(replyBranchResponse.statusCode, 201, replyBranchResponse.body)
  const replyBranch = replyBranchResponse.json().data
  const replyBranchId = replyBranch.conversation.id as string
  assert.notEqual(replyBranchId, userBranchId)
  const replyBranchProjection = await getProjection(app, replyBranchId)
  const replyBranchItems = replyBranchProjection.items as any[]
  assert.deepEqual(
    replyBranchItems.map((item) => item.sourceType),
    sourceItems.filter((item) => item.seq <= firstReply.seq).map((item) => item.sourceType),
  )
  assert.ok(!replyBranchItems.some((item) => item.body === '第二问'))
  const copiedReply = replyBranchItems.find((item) => item.sourceType === 'studio_reply')
  assert.ok(copiedReply)
  assert.notEqual(copiedReply.id, firstReply.id)
  assert.notEqual(copiedReply.sourceId, firstReply.sourceId)
  assert.notEqual(copiedReply.payload.generationId, firstReply.payload.generationId)
  assert.equal(copiedReply.payload.state, 'completed')
  assert.equal(copiedReply.payload.targetName, firstReply.payload.targetName)
  assert.equal(copiedReply.payload.modelId, firstReply.payload.modelId)
  assert.equal(replyBranchProjection.studio.latestGeneration.state, 'completed')
  assert.equal(replyBranchProjection.studio.canRegenerate, true)
  const branchGeneration = services.db
    .prepare('SELECT id, cid, turn_id, item_id FROM studio_generations WHERE cid = ?')
    .all(replyBranchId) as Array<{ id: string; cid: string; turn_id: string; item_id: string }>
  assert.equal(branchGeneration.length, 1)
  assert.equal(branchGeneration[0]!.cid, replyBranchId)
  assert.notEqual(branchGeneration[0]!.id, firstReply.sourceId)

  // Idempotent replay with the same key returns the same branch.
  const replay = await postBranch(
    app,
    sourceId,
    { itemId: firstReply.id },
    'branch-reply-key',
  )
  assert.equal(replay.statusCode, 201, replay.body)
  assert.equal(replay.json().data.conversation.id, replyBranchId)
  const countAfterReplay = Number(
    (
      services.db
        .prepare("SELECT COUNT(*) AS count FROM work_conversations WHERE id <> ?")
        .get(sourceId) as { count: number }
    ).count,
  )
  const conflict = await postBranch(
    app,
    sourceId,
    { itemId: firstReply.id, title: '不同请求' },
    'branch-reply-key',
  )
  assert.equal(conflict.statusCode, 409, conflict.body)
  assert.equal(conflict.json().error.code, 'IDEMPOTENCY_KEY_REUSED')
  const countAfterConflict = Number(
    (
      services.db
        .prepare("SELECT COUNT(*) AS count FROM work_conversations WHERE id <> ?")
        .get(sourceId) as { count: number }
    ).count,
  )
  assert.equal(countAfterConflict, countAfterReplay)

  // Source conversation is completely unchanged.
  const sourceAfter = await getProjection(app, sourceId)
  const sourceAfterSnapshot = JSON.stringify({
    conversation: sourceAfter.conversation,
    members: sourceAfter.members,
    items: sourceAfter.items,
    studio: sourceAfter.studio,
  })
  assert.equal(sourceAfterSnapshot, sourceBefore)
})

test('branch rejects active generations, task turns and activity items with clear errors', async context => {
  const root = makeTempDir('relay-studio-branch-reject-')
  const instance = await createTestApp(root)
  context.after(instance.close)
  const { app, services } = instance

  const created = await postConversation(app, {
    input: replyInput({ clientId: 'reject-turn-1', body: '普通问题' }),
  })
  const conversationId = created.conversation.id as string
  const completed = await waitCompleted(app, conversationId, 'reject-turn-1')
  const projection = await getProjection(app, conversationId)
  const userItem = projection.items.find((item: any) => item.sourceType === 'studio_user')
  const generationId = completed.generation.id as string

  // Active generation: branch is rejected and source state restored afterwards.
  services.db
    .prepare("UPDATE studio_generations SET state = 'streaming' WHERE id = ?")
    .run(generationId)
  const activeResponse = await postBranch(app, conversationId, { itemId: userItem.id }, key('branch-active'))
  assert.equal(activeResponse.statusCode, 409, activeResponse.body)
  assert.equal(activeResponse.json().error.code, 'GENERATION_BUSY')
  assert.match(activeResponse.json().error.message, /生成|分支/)
  services.db
    .prepare("UPDATE studio_generations SET state = 'completed' WHERE id = ?")
    .run(generationId)

  // Non-reply task turn: rejected.
  services.db
    .prepare("UPDATE studio_turns SET route = 'task' WHERE cid = ?")
    .run(conversationId)
  const taskResponse = await postBranch(app, conversationId, { itemId: userItem.id }, key('branch-task'))
  assert.equal(taskResponse.statusCode, 409, taskResponse.body)
  assert.match(taskResponse.json().error.message, /reply|普通/)
  services.db
    .prepare("UPDATE studio_turns SET route = 'reply' WHERE cid = ?")
    .run(conversationId)

  // Activity item: rejected as un-copyable workflow/activity data.
  services.db
    .prepare(
      `INSERT INTO work_conversation_items(
        id, work_conversation_id, seq, kind, source_type, source_id, source_key, author_ref, body,
        payload_json, item_revision, created_at, updated_at
      ) VALUES (?, ?, ?, 'activity', 'attempt_activity', NULL, ?, 'system', '工具运行日志', '{}', 0, ?, ?)`,
    )
    .run(
      'ITM-ACTIVITY-BRANCH',
      conversationId,
      99,
      'studio:activity:branch-test',
      new Date().toISOString(),
      new Date().toISOString(),
    )
  const activityResponse = await postBranch(app, conversationId, { itemId: userItem.id }, key('branch-activity'))
  assert.equal(activityResponse.statusCode, 409, activityResponse.body)
  assert.match(activityResponse.json().error.message, /活动|不可复制|普通/)
})

test('branch copies validated space binding and member scope into an independent conversation', async context => {
  const root = makeTempDir('relay-studio-branch-space-')
  const instance = await createTestApp(root)
  context.after(instance.close)
  const { app, services } = instance
  const project = await registerRepo(app, root, 'BRANCH2')

  const spaceResponse = await app.inject({
    method: 'POST',
    url: '/api/v1/studio/spaces',
    headers: { 'idempotency-key': key('branch-space-create') },
    payload: {
      name: '分支空间',
      exchangeParentDir: path.join(root, 'exchange'),
      members: [{ projectId: project.id, target: { ...AGENT_TARGET }, treeMode: 'base' }],
    },
  })
  assert.equal(spaceResponse.statusCode, 201, spaceResponse.body)
  const space = spaceResponse.json().data.item as { id: string; version: number }

  const created = await postConversation(app, {
    projectIds: [project.id],
    input: replyInput({ clientId: 'branch-space-turn', body: '空间问题', projectIds: [project.id] }),
  })
  const sourceId = created.conversation.id as string
  await waitCompleted(app, sourceId, 'branch-space-turn')
  let sourceProjection = await getProjection(app, sourceId)
  const bindResponse = await app.inject({
    method: 'PUT',
    url: `/api/v1/studio/conversations/${sourceId}/space`,
    headers: { 'idempotency-key': key('branch-space-bind') },
    payload: {
      expectedConversationRevision: sourceProjection.conversation.revision,
      space: { id: space.id, version: space.version },
    },
  })
  assert.equal(bindResponse.statusCode, 200, bindResponse.body)
  sourceProjection = await getProjection(app, sourceId)
  const replyItem = sourceProjection.items.find((item: any) => item.sourceType === 'studio_reply')
  assert.ok(replyItem)

  const branchResponse = await postBranch(
    app,
    sourceId,
    { itemId: replyItem.id, title: '空间分支自定义标题' },
    key('branch-space'),
  )
  assert.equal(branchResponse.statusCode, 201, branchResponse.body)
  const branch = branchResponse.json().data
  const branchId = branch.conversation.id as string
  assert.equal(branch.conversation.title, '空间分支自定义标题')
  assert.equal(branch.conversation.spaceId, space.id)
  assert.deepEqual(
    branch.members.map((member: any) => member.projectId),
    [project.id],
  )
  const branchProjection = await getProjection(app, branchId)
  assert.equal(branchProjection.conversation.spaceId, space.id)
  assert.equal(branchProjection.members[0].projectId, project.id)
  const binding = services.db
    .prepare('SELECT * FROM studio_conversation_spaces WHERE conversation_id = ?')
    .get(branchId) as { space_id: string; space_version: number } | undefined
  assert.ok(binding)
  assert.equal(binding.space_id, space.id)
  assert.equal(Number(binding.space_version), space.version)
  const sourceBinding = services.db
    .prepare('SELECT * FROM studio_conversation_spaces WHERE conversation_id = ?')
    .get(sourceId) as { space_id: string } | undefined
  assert.equal(sourceBinding?.space_id, space.id)
  assert.notEqual(branchProjection.conversation.activeMissionId, sourceProjection.conversation.activeMissionId)
  const branchMission = services.db
    .prepare('SELECT space_id FROM missions WHERE id = ?')
    .get(branchProjection.conversation.activeMissionId) as { space_id: string | null } | undefined
  assert.equal(branchMission?.space_id, space.id)
})
