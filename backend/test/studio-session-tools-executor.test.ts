import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import test from 'node:test'
import type { TestContext } from 'node:test'
import { setTimeout as delay } from 'node:timers/promises'
import {
  createStudioSessionToolCatalog,
} from '../src/studio/session-tools/catalog.js'
import {
  StudioToolError,
} from '../src/studio/session-tools/executor.js'
import type {
  SessionToolCallContext,
  SessionToolDefinition,
  SessionToolExecutor,
} from '../src/studio/session-tools/contract.js'
import { createTempGitRepo, createTestApp, makeTempDir } from './helper.js'

type TestInstance = Awaited<ReturnType<typeof createTestApp>>

const REQUIRED_TOOL_NAMES = [
  'get_overview',
  'search',
  'list_projects',
  'list_targets',
  'list_spaces',
  'get_space',
  'list_workflows',
  'list_automations',
  'list_git_worktrees',
  'create_project',
  'update_project',
  'create_space',
  'update_space',
  'delete_space',
  'attach_project',
  'create_conversation',
  'workspace_tree',
  'read_file',
  'search_files',
  'write_file',
  'create_entry',
  'rename_entry',
  'delete_entry',
  'git_status',
  'git_diff',
  'git_history',
  'git_remote',
  'git_action',
  'git_worktree_create',
  'git_worktree_delete',
  'run_command',
  'terminal_open',
  'terminal_send',
  'terminal_read',
  'terminal_close',
  'create_workflow',
  'update_workflow',
  'run_workflow',
  'get_workflow_run',
  'workflow_run_action',
  'create_automation',
  'update_automation',
  'delete_automation',
  'run_automation',
  'browser_open',
  'browser_action',
  'browser_read',
  'browser_close',
  'ssh_list_hosts',
  'ssh_list_projects',
  'ssh_exec',
  'ssh_start_task',
  'ssh_task_status',
  'ssh_task_cancel',
  'ssh_list_files',
  'ssh_read_file',
  'ssh_write_file',
  'ssh_git_status',
  'forge_status',
  'forge_read_issue',
  'forge_checks',
  'forge_create_pr',
] as const

let idSeq = 0
function key(prefix: string): string {
  idSeq += 1
  return `${prefix}-${idSeq}-${Math.random().toString(36).slice(2, 8)}`
}

function ctx(conversationId: string, overrides: Partial<SessionToolCallContext> = {}): SessionToolCallContext {
  return {
    conversationId,
    generationId: 'GEN-TEST',
    turnId: 'TURN-TEST',
    projectIds: [],
    permissionMode: 'full_access',
    callId: 'call-test',
    toolName: '',
    spaceId: null,
    ...overrides,
  }
}

async function setup(context: TestContext, prefix: string) {
  const root = makeTempDir(prefix)
  const instance = await createTestApp(root)
  context.after(instance.close)
  const catalog = createStudioSessionToolCatalog({
    app: instance.app,
    services: instance.services,
  })
  const definitionsByName = new Map<string, SessionToolDefinition>(
    catalog.definitions.map((definition) => [definition.name, definition]),
  )
  return {
    root,
    instance,
    app: instance.app,
    services: instance.services,
    db: instance.services.db,
    definitions: catalog.definitions,
    definitionsByName,
    executor: catalog.executor,
  }
}

async function createEmptyConversation(app: TestInstance['app']): Promise<{ id: string; revision: number }> {
  const response = await app.inject({
    method: 'POST',
    url: '/api/v1/studio/conversations',
    headers: { 'idempotency-key': key('conv') },
    payload: {},
  })
  assert.equal(response.statusCode, 201, response.body)
  return response.json().data.conversation as { id: string; revision: number }
}

async function expectToolError(
  promise: Promise<unknown>,
  expectedCode?: string,
  expectedStatus?: number,
): Promise<StudioToolError> {
  try {
    await promise
  } catch (error) {
    assert.ok(error instanceof Error, 'expected an Error')
    if (error instanceof StudioToolError) {
      if (expectedCode !== undefined) {
        assert.equal(error.code, expectedCode, `${error.code}: ${error.message}`)
      }
      if (expectedStatus !== undefined) {
        assert.equal(error.statusCode, expectedStatus, error.message)
      }
      assert.ok(error.message.startsWith(`[${error.code}]`), `message should carry [code]: ${error.message}`)
      return error
    }
    assert.fail(`expected StudioToolError, got ${String(error)}`)
  }
  assert.fail('expected tool call to fail')
}

async function run(
  executor: SessionToolExecutor,
  toolName: string,
  args: Record<string, unknown>,
  callCtx: SessionToolCallContext,
): Promise<any> {
  return executor.execute(toolName, args, callCtx)
}

function memberCount(db: TestInstance['services']['db'], conversationId: string): number {
  const row = db
    .prepare('SELECT COUNT(*) AS count FROM work_conversation_members WHERE work_conversation_id = ?')
    .get(conversationId) as { count: number | bigint }
  return Number(row.count)
}

test('catalog exposes all required tools with strict JSON schemas, unique names and summaries', async (context) => {
  const { executor, definitions, definitionsByName } = await setup(context, 'relay-tools-catalog-')

  assert.equal(definitions.length, REQUIRED_TOOL_NAMES.length)
  assert.equal(new Set(definitions.map((definition) => definition.name)).size, definitions.length)
  for (const name of REQUIRED_TOOL_NAMES) {
    assert.ok(definitionsByName.has(name), `missing tool definition: ${name}`)
  }
  const validCategories = new Set(['read', 'edit', 'create', 'execute', 'destructive'])
  for (const definition of definitions) {
    assert.ok(definition.title.length > 0, `${definition.name} title`)
    assert.ok(definition.description.length >= 20, `${definition.name} description`)
    assert.ok(validCategories.has(definition.category), `${definition.name} category`)
    const schema = definition.inputSchema as Record<string, unknown>
    assert.equal(schema.type, 'object', `${definition.name} schema.type`)
    assert.equal(typeof schema.properties, 'object', `${definition.name} schema.properties`)
    assert.equal(schema.additionalProperties, false, `${definition.name} additionalProperties`)
    assert.ok(Array.isArray(schema.required), `${definition.name} schema.required`)
    assert.equal(typeof definition.summarize, 'function', `${definition.name} summarize`)
    const summary = definition.summarize!({})
    assert.equal(typeof summary, 'string', `${definition.name} summarize result`)
    assert.ok(!summary.includes('\n'), `${definition.name} summary single-line`)
  }
  assert.equal(definitionsByName.get('delete_space')?.category, 'destructive')
  assert.equal(definitionsByName.get('write_file')?.category, 'edit')
  assert.equal(definitionsByName.get('run_command')?.category, 'execute')
  assert.equal(definitionsByName.get('forge_create_pr')?.category, 'create')
  assert.equal(definitionsByName.get('forge_read_issue')?.category, 'read')

  // Unknown tool and argument validation errors carry real codes.
  await expectToolError(
    executor.execute('not_a_tool', {}, ctx('CNV-MISSING')),
    'TOOL_NOT_FOUND',
    404,
  )
  await expectToolError(
    executor.execute('search', {}, ctx('CNV-MISSING')),
    'TOOL_ARGUMENT_INVALID',
    400,
  )
  await expectToolError(
    executor.execute('search', { q: 'x', extra: true }, ctx('CNV-MISSING')),
    'TOOL_ARGUMENT_INVALID',
    400,
  )
  await expectToolError(
    executor.execute('run_command', { command: 'echo hi', cwd: process.cwd() }, ctx('CNV-MISSING')),
    'TOOL_ARGUMENT_INVALID',
    400,
  )
  // The model cannot smuggle `confirm` to bypass the approval gate.
  await expectToolError(
    executor.execute(
      'forge_create_pr',
      { projectId: 'PRJ-NOPE', title: 't', body: 'b', confirm: true },
      ctx('CNV-MISSING'),
    ),
    'TOOL_ARGUMENT_INVALID',
    400,
  )
  await expectToolError(
    executor.execute(
      'git_worktree_delete',
      { worktreeId: 'wt-x', expectedHead: 'abc', confirm: true },
      ctx('CNV-MISSING'),
    ),
    'TOOL_ARGUMENT_INVALID',
    400,
  )
})

test('projects, spaces and conversations: create/attach/update/auto-target/delete and scope rejection', async (context) => {
  const { app, executor, db, root } = await setup(context, 'relay-tools-projects-')
  const conversation = await createEmptyConversation(app)
  const callCtx = ctx(conversation.id)

  const repoA = createTempGitRepo(root, 'repo-alpha')
  const repoB = createTempGitRepo(root, 'repo-beta')
  const repoForeign = createTempGitRepo(root, 'repo-foreign')

  // Invalid argument + invalid path errors are real.
  await expectToolError(
    run(executor, 'create_project', { code: 'X', path: repoA }, callCtx),
    'TOOL_ARGUMENT_INVALID',
    400,
  )
  const emptyDir = path.join(root, 'not-a-git-repo')
  fs.mkdirSync(emptyDir, { recursive: true })
  await expectToolError(
    run(executor, 'create_project', { code: 'NOTGIT', path: emptyDir }, callCtx),
    'NOT_A_GIT_REPO',
    400,
  )

  const createdA = await run(
    executor,
    'create_project',
    { code: 'alpha', name: 'Alpha Repo', path: repoA },
    callCtx,
  )
  assert.equal(createdA.attached, true)
  assert.equal(createdA.project.code, 'ALPHA')
  assert.equal(createdA.project.path, repoA)
  assert.deepEqual(createdA.addedProjectIds, [createdA.project.id])
  assert.equal(memberCount(db, conversation.id), 1)
  assert.deepEqual(createdA.project.allowedHarnesses, ['PI', 'DSH', 'OPENCODE'])

  // Duplicate code/path is rejected.
  await expectToolError(
    run(executor, 'create_project', { code: 'alpha', path: repoA }, callCtx),
    'RESOURCE_IN_USE',
    409,
  )

  const createdB = await run(
    executor,
    'create_project',
    { code: 'BETA', name: 'Beta Repo', path: repoB, attachToConversation: false },
    callCtx,
  )
  assert.equal(createdB.attached, false)
  assert.equal(memberCount(db, conversation.id), 1)

  const projects = await run(executor, 'list_projects', {}, callCtx)
  assert.ok(projects.items.some((item: any) => item.id === createdA.project.id))
  assert.ok(projects.items.some((item: any) => item.id === createdB.project.id))

  const foreign = await run(
    executor,
    'create_project',
    { code: 'FOREIGN', path: repoForeign, attachToConversation: false },
    callCtx,
  )
  // Non-member project access is rejected with an explicit scope error.
  await expectToolError(
    run(executor, 'workspace_tree', { projectId: foreign.project.id }, callCtx),
    'TOOL_SCOPE_DENIED',
    403,
  )
  await expectToolError(
    run(executor, 'git_status', { projectId: foreign.project.id }, callCtx),
    'TOOL_SCOPE_DENIED',
    403,
  )
  await expectToolError(
    run(executor, 'list_git_worktrees', { projectId: foreign.project.id }, callCtx),
    'TOOL_SCOPE_DENIED',
    403,
  )

  const attached = await run(
    executor,
    'attach_project',
    { projectIds: [createdB.project.id], purpose: '需要 Beta 项目协作' },
    callCtx,
  )
  assert.deepEqual(attached.addedProjectIds, [createdB.project.id])
  assert.equal(memberCount(db, conversation.id), 2)
  assert.equal(attached.conversation.revision, 2)
  await expectToolError(run(executor, 'attach_project', {}, callCtx), 'TOOL_ARGUMENT_INVALID', 400)

  const updated = await run(
    executor,
    'update_project',
    { projectId: createdB.project.id, autoCrossReview: true, policy: '新策略' },
    callCtx,
  )
  assert.equal(updated.project.autoCrossReview, true)
  const betaRow = db.prepare('SELECT auto_cross_review, policy FROM projects WHERE id = ?').get(createdB.project.id) as {
    auto_cross_review: number
    policy: string
  }
  assert.equal(Number(betaRow.auto_cross_review), 1)
  assert.equal(betaRow.policy, '新策略')
  await expectToolError(
    run(executor, 'update_project', { projectId: createdB.project.id }, callCtx),
    'TOOL_ARGUMENT_INVALID',
    400,
  )

  // create_space: no projects available + no projectIds is an explicit error.
  const emptyConversation = await createEmptyConversation(app)
  await expectToolError(
    run(executor, 'create_space', { name: 'Empty' }, ctx(emptyConversation.id)),
    'TOOL_ARGUMENT_INVALID',
    400,
  )
  await expectToolError(
    run(executor, 'create_space', { name: 'Bad', projectIds: ['PRJ-NOPE'] }, callCtx),
    'TARGET_SCOPE_MISMATCH',
    422,
  )

  const exchangeParent = path.join(root, 'space-exchange-test')
  const createdSpace = await run(
    executor,
    'create_space',
    { name: 'Alpha Beta Space', exchangeParentDir: exchangeParent },
    callCtx,
  )
  const space = createdSpace.space
  assert.match(space.id, /^SPC-/)
  assert.equal(space.version, 1)
  assert.equal(space.name, 'Alpha Beta Space')
  assert.ok(space.exchangeDir.startsWith(exchangeParent))
  assert.ok(fs.statSync(space.exchangeDir).isDirectory())
  assert.equal(space.members.length, 2)
  assert.deepEqual(
    space.members.map((member: any) => member.projectId).sort(),
    [createdA.project.id, createdB.project.id].sort(),
  )
  for (const member of space.members) {
    assert.equal(member.treeMode, 'base')
    assert.ok(['agent', 'engine'].includes(member.target.kind))
    assert.ok(typeof member.target.id === 'string' && member.target.id.length > 0)
    assert.ok(Number.isInteger(member.target.version) && member.target.version >= 1)
  }

  const listedSpaces = await run(executor, 'list_spaces', {}, callCtx)
  assert.ok(listedSpaces.items.some((item: any) => item.id === space.id))
  const fetchedSpace = await run(executor, 'get_space', { spaceId: space.id }, callCtx)
  assert.equal(fetchedSpace.space.id, space.id)
  assert.equal(fetchedSpace.space.exchangeDir, space.exchangeDir)
  await expectToolError(run(executor, 'get_space', { spaceId: 'SPC-NOPE' }, callCtx), 'RESOURCE_NOT_FOUND', 404)

  // space treeMode=space creates a real independent worktree and reports it.
  const spaceWithWorktree = await run(
    executor,
    'create_space',
    {
      name: 'Space Worktree',
      exchangeParentDir: path.join(root, 'space-exchange-worktree'),
      projectIds: [createdA.project.id],
      members: [
        {
          projectId: createdA.project.id,
          target: { kind: 'engine', id: 'eng-pi', version: 1 },
          treeMode: 'space',
        },
      ],
    },
    callCtx,
  )
  const worktreeMember = spaceWithWorktree.space.members[0]
  assert.equal(worktreeMember.treeMode, 'space')
  assert.ok(worktreeMember.worktree?.worktreePath, JSON.stringify(worktreeMember))
  assert.ok(fs.existsSync(worktreeMember.worktree.worktreePath))
  assert.ok(fs.existsSync(path.join(worktreeMember.worktree.worktreePath, '.git')))

  const spaceConversation = await run(
    executor,
    'create_conversation',
    { title: 'Space Worktree Conversation', projectIds: [createdA.project.id], spaceId: spaceWithWorktree.space.id },
    callCtx,
  )
  const spaceCtx = ctx(spaceConversation.conversationId)
  const spaceOverview = await run(executor, 'get_overview', {}, spaceCtx)
  assert.equal(spaceOverview.members[0].rootKind, 'space')
  const spaceStatus = await run(executor, 'git_status', {}, spaceCtx)
  assert.equal(spaceStatus.branch, worktreeMember.worktree.branch)
  assert.match(spaceStatus.worktreeId, /^wt-/)
  assert.equal(spaceStatus.worktreeId, spaceOverview.members[0].worktreeId)
  assert.equal(spaceStatus.locationId, spaceOverview.members[0].locationId)
  const branchCommand = await run(executor, 'run_command', { command: 'git branch --show-current' }, spaceCtx)
  assert.equal(branchCommand.exitCode, 0, JSON.stringify(branchCommand))
  assert.equal(branchCommand.stdout.trim(), worktreeMember.worktree.branch)
  assert.notEqual(branchCommand.stdout.trim(), 'main')
  await expectToolError(
    run(executor, 'git_status', { worktreeId: 'main' }, spaceCtx),
    'TARGET_SCOPE_MISMATCH',
    422,
  )

  const renamedSpace = await run(
    executor,
    'update_space',
    { spaceId: space.id, name: 'Renamed Space', expectedVersion: 1 },
    callCtx,
  )
  assert.equal(renamedSpace.space.version, 2)
  assert.equal(renamedSpace.space.name, 'Renamed Space')
  await expectToolError(
    run(executor, 'update_space', { spaceId: space.id, name: 'Stale', expectedVersion: 1 }, callCtx),
    'VERSION_CONFLICT',
    409,
  )

  // update with omitted expectedVersion fetches the current version.
  const updatedMembers = await run(
    executor,
    'update_space',
    {
      spaceId: space.id,
      members: [
        {
          projectId: createdA.project.id,
          target: { kind: 'engine', id: 'eng-pi', version: 1 },
        },
      ],
    },
    callCtx,
  )
  assert.equal(updatedMembers.space.version, 3)
  assert.equal(updatedMembers.space.members.length, 1)
  assert.equal(updatedMembers.space.members[0].treeMode, 'base')

  const overview = await run(executor, 'get_overview', {}, callCtx)
  assert.equal(overview.conversation.id, conversation.id)
  assert.equal(overview.conversation.cid, conversation.id)
  assert.equal(overview.members.length, 2)
  assert.ok(overview.projects.some((item: any) => item.id === createdA.project.id))
  assert.ok(overview.spaces.some((item: any) => item.id === space.id))
  assert.ok(overview.targets.length > 0)
  assert.ok(overview.targets.some((target: any) => target.id === 'eng-pi'))
  assert.ok(overview.workflows && Array.isArray(overview.workflows.items))
  assert.ok(overview.automations && Array.isArray(overview.automations.items))

  // create_conversation with space binding uses real routes and latest revision.
  const boundConversation = await run(
    executor,
    'create_conversation',
    { title: 'Bound Conversation', projectIds: [createdA.project.id], spaceId: space.id },
    callCtx,
  )
  assert.match(boundConversation.conversationId, /^CNV-/)
  assert.equal(boundConversation.spaceBinding.bound, true, JSON.stringify(boundConversation))
  assert.equal(boundConversation.conversation.spaceId, space.id)
  const boundRow = db
    .prepare('SELECT space_id FROM work_conversations WHERE id = ?')
    .get(boundConversation.conversationId) as { space_id: string | null }
  assert.equal(boundRow.space_id, space.id)
  const bindingRow = db
    .prepare('SELECT space_id, space_version FROM studio_conversation_spaces WHERE conversation_id = ?')
    .get(boundConversation.conversationId) as { space_id: string; space_version: number | bigint }
  assert.equal(bindingRow.space_id, space.id)
  assert.equal(Number(bindingRow.space_version), 3)

  // create_conversation with space binding + startWith submits the first input
  // after binding (so binding succeeds) and returns the real receipt.
  const conversationWithInput = await run(
    executor,
    'create_conversation',
    {
      title: 'Bound With Input',
      spaceId: space.id,
      startWith: {
        target: { kind: 'model', id: 'mdl-chat', version: 1 },
        body: '请总结当前状态',
        route: 'reply',
      },
    },
    callCtx,
  )
  assert.equal(conversationWithInput.spaceBinding.bound, true, JSON.stringify(conversationWithInput))
  assert.ok(conversationWithInput.receipt, 'expected receipt')
  assert.equal(conversationWithInput.receipt.route, 'reply')
  assert.equal(conversationWithInput.receipt.conversationId, conversationWithInput.conversationId)
  assert.equal(conversationWithInput.revision, conversationWithInput.receipt.conversationRevision)

  // create_conversation startWith invalid target returns the real route error.
  await expectToolError(
    run(
      executor,
      'create_conversation',
      {
        title: 'Bad target',
        startWith: {
          target: { kind: 'model', id: 'mdl-missing', version: 1 },
          body: 'hello',
          route: 'reply',
        },
      },
      callCtx,
    ),
    'TARGET_CHANGED',
    409,
  )

  // The bound conversation blocks archiving the space (real backend guard).
  await expectToolError(
    run(executor, 'delete_space', { spaceId: space.id }, callCtx),
    'RESOURCE_IN_USE',
    409,
  )
  // Unbind the bound conversations via the real route, then archive succeeds.
  for (const conversationId of [boundConversation.conversationId, conversationWithInput.conversationId]) {
    const boundView = await app.inject({
      method: 'GET',
      url: `/api/v1/conversations/${conversationId}`,
    })
    assert.equal(boundView.statusCode, 200, boundView.body)
    const boundRevision = boundView.json().data.conversation.revision as number
    const unbound = await app.inject({
      method: 'PUT',
      url: `/api/v1/studio/conversations/${conversationId}/space`,
      headers: { 'idempotency-key': key('unbind') },
      payload: { expectedConversationRevision: boundRevision, space: null },
    })
    assert.equal(unbound.statusCode, 200, unbound.body)
  }
  // delete_space with omitted expectedVersion fetches current version.
  const deleted = await run(executor, 'delete_space', { spaceId: space.id }, callCtx)
  assert.equal(deleted.removed, true)
  const archived = await run(executor, 'get_space', { spaceId: space.id }, callCtx)
  assert.ok(archived.space.archivedAt, JSON.stringify(archived))
  const spacesAfterArchive = await run(executor, 'list_spaces', {}, callCtx)
  assert.ok(!spacesAfterArchive.items.some((item: any) => item.id === space.id))
})

test('workspace editor tools operate on a real temp project with sha conflict protection', async (context) => {
  const { app, executor, root, db } = await setup(context, 'relay-tools-workspace-')
  const conversation = await createEmptyConversation(app)
  const callCtx = ctx(conversation.id)
  const repo = createTempGitRepo(root, 'repo-workspace')
  const created = await run(
    executor,
    'create_project',
    { code: 'WS', name: 'Workspace Repo', path: repo },
    callCtx,
  )
  const projectId = created.project.id as string
  // Single-member auto resolution works for workspace/git tools.
  const tree = await run(executor, 'workspace_tree', {}, callCtx)
  assert.equal(tree.workspace.projectId, projectId)
  assert.ok(tree.entries.some((entry: any) => entry.path === 'README.md' && entry.kind === 'file'))
  assert.equal(tree.truncated, false)

  const original = await run(executor, 'read_file', { path: 'README.md' }, callCtx)
  assert.equal(original.content, '# Sample Repo\n')
  assert.match(original.sha256, /^[0-9a-f]{64}$/)
  assert.equal(original.truncated, false)
  assert.equal(fs.readFileSync(path.join(repo, 'README.md'), 'utf8'), '# Sample Repo\n')

  // write_file requires expectedSha256 and rejects stale digests via real route.
  await expectToolError(
    run(executor, 'write_file', { path: 'README.md', content: 'x' }, callCtx),
    'TOOL_ARGUMENT_INVALID',
    400,
  )
  await expectToolError(
    run(
      executor,
      'write_file',
      { path: 'README.md', content: 'stale', expectedSha256: '0'.repeat(64) },
      callCtx,
    ),
    'VERSION_CONFLICT',
    409,
  )
  assert.equal(fs.readFileSync(path.join(repo, 'README.md'), 'utf8'), '# Sample Repo\n')

  const updated = await run(
    executor,
    'write_file',
    { path: 'README.md', content: '# Updated Repo\n', expectedSha256: original.sha256 },
    callCtx,
  )
  assert.match(updated.sha256, /^[0-9a-f]{64}$/)
  assert.notEqual(updated.sha256, original.sha256)
  assert.equal(fs.readFileSync(path.join(repo, 'README.md'), 'utf8'), '# Updated Repo\n')
  const reread = await run(executor, 'read_file', { projectId, path: 'README.md' }, callCtx)
  assert.equal(reread.content, '# Updated Repo\n')
  assert.equal(reread.sha256, updated.sha256)

  // Stale expectedSha256 after an external write is rejected by the route.
  fs.writeFileSync(path.join(repo, 'README.md'), '# External\n', 'utf8')
  await expectToolError(
    run(
      executor,
      'write_file',
      { path: 'README.md', content: 'overwrite', expectedSha256: updated.sha256 },
      callCtx,
    ),
    'VERSION_CONFLICT',
    409,
  )
  assert.equal(fs.readFileSync(path.join(repo, 'README.md'), 'utf8'), '# External\n')

  // create_entry directory + file, search, rename, delete.
  const dir = await run(executor, 'create_entry', { path: 'src', kind: 'directory' }, callCtx)
  assert.equal(dir.kind, 'directory')
  assert.ok(fs.statSync(path.join(repo, 'src')).isDirectory())
  const file = await run(
    executor,
    'create_entry',
    { path: 'src/a.txt', kind: 'file', content: 'alpha\n' },
    callCtx,
  )
  assert.equal(file.kind, 'file')
  assert.match(file.sha256, /^[0-9a-f]{64}$/)
  assert.equal(fs.readFileSync(path.join(repo, 'src', 'a.txt'), 'utf8'), 'alpha\n')
  await expectToolError(
    run(executor, 'create_entry', { path: 'src/a.txt', kind: 'file', content: 'dup' }, callCtx),
    'VERSION_CONFLICT',
    409,
  )
  await expectToolError(
    run(executor, 'create_entry', { path: '.env', kind: 'file', content: 'SECRET=1' }, callCtx),
    'PATH_NOT_ALLOWED',
    403,
  )

  const searched = await run(executor, 'search_files', { q: 'a.txt' }, callCtx)
  assert.ok(searched.items.some((item: any) => item.path === 'src/a.txt'), JSON.stringify(searched))

  const renamed = await run(
    executor,
    'rename_entry',
    { path: 'src/a.txt', newPath: 'src/b.txt', expectedSha256: file.sha256 },
    callCtx,
  )
  assert.equal(renamed.path, 'src/b.txt')
  assert.equal(renamed.previousPath, 'src/a.txt')
  assert.ok(!fs.existsSync(path.join(repo, 'src', 'a.txt')))
  assert.equal(fs.readFileSync(path.join(repo, 'src', 'b.txt'), 'utf8'), 'alpha\n')

  const bRead = await run(executor, 'read_file', { path: 'src/b.txt' }, callCtx)
  // Old digest after an update must fail.
  await run(
    executor,
    'write_file',
    { path: 'src/b.txt', content: 'beta\n', expectedSha256: bRead.sha256 },
    callCtx,
  )
  await expectToolError(
    run(
      executor,
      'rename_entry',
      { path: 'src/b.txt', newPath: 'src/c.txt', expectedSha256: bRead.sha256 },
      callCtx,
    ),
    'VERSION_CONFLICT',
    409,
  )

  // Protected sensitive file cannot be read through the workspace route.
  fs.writeFileSync(path.join(repo, '.env'), 'WS_TOKEN=do-not-expose\n', 'utf8')
  const envError = await expectToolError(run(executor, 'read_file', { path: '.env' }, callCtx))
  assert.ok(['PATH_NOT_ALLOWED', 'VALIDATION_ERROR'].includes((envError as StudioToolError).code))

  const deletedFile = await run(executor, 'delete_entry', { path: 'src/b.txt' }, callCtx)
  assert.equal(deletedFile.deleted, true)
  assert.ok(!fs.existsSync(path.join(repo, 'src', 'b.txt')))
  // Non-empty directory requires recursive:true.
  await run(executor, 'create_entry', { path: 'src/keep.txt', kind: 'file', content: 'keep\n' }, callCtx)
  await expectToolError(
    run(executor, 'delete_entry', { path: 'src' }, callCtx),
    'VERSION_CONFLICT',
    409,
  )
  const deletedDir = await run(executor, 'delete_entry', { path: 'src', recursive: true }, callCtx)
  assert.equal(deletedDir.deleted, true)
  assert.ok(!fs.existsSync(path.join(repo, 'src')))

  void db
})

test('git actions, run_command, worktrees and terminals execute for real', async (context) => {
  const { app, executor, root, db } = await setup(context, 'relay-tools-exec-')
  const conversation = await createEmptyConversation(app)
  const callCtx = ctx(conversation.id)
  const repo = createTempGitRepo(root, 'repo-exec')
  const created = await run(executor, 'create_project', { code: 'EXEC', path: repo }, callCtx)
  const projectId = created.project.id as string

  // Workspace write creates a real dirty file for Git flows.
  await run(executor, 'create_entry', { path: 'feature.txt', kind: 'file', content: 'hello git\n' }, callCtx)

  const statusBefore = await run(executor, 'git_status', {}, callCtx)
  assert.equal(statusBefore.branch, 'main')
  assert.match(statusBefore.head, /^[0-9a-f]{40}$/)
  assert.equal(statusBefore.clean, false)
  assert.equal(statusBefore.dirty, true)
  assert.ok(statusBefore.files.some((file: any) => file.path === 'feature.txt'))
  assert.equal(typeof statusBefore.indexDigest, 'string')

  await expectToolError(
    run(executor, 'git_action', { action: 'stage' }, callCtx),
    'TOOL_ARGUMENT_INVALID',
    400,
  )
  await expectToolError(
    run(executor, 'git_action', { action: 'reset', paths: ['feature.txt'] }, callCtx),
    'TOOL_ARGUMENT_INVALID',
    400,
  )

  const staged = await run(executor, 'git_action', { action: 'stage', paths: ['feature.txt'] }, callCtx)
  assert.match(staged.summary, /暂存/)
  const statusStaged = await run(executor, 'git_status', {}, callCtx)
  assert.equal(statusStaged.clean, false)

  const diff = await run(executor, 'git_diff', { path: 'feature.txt' }, callCtx)
  assert.match(diff.diff, /\+hello git/)
  assert.ok(diff.files.some((file: any) => file.path === 'feature.txt'))
  assert.equal(diff.truncated, false)

  const committed = await run(
    executor,
    'git_action',
    { action: 'commit', message: 'feat: add feature' },
    callCtx,
  )
  assert.match(committed.commit, /^[0-9a-f]{40}$/)
  assert.equal(committed.head, committed.commit)
  const statusAfterCommit = await run(executor, 'git_status', {}, callCtx)
  assert.equal(statusAfterCommit.clean, true)
  assert.equal(statusAfterCommit.head, committed.commit)

  const history = await run(executor, 'git_history', { limit: 5 }, callCtx)
  assert.equal(history.commits[0].subject, 'feat: add feature')
  assert.equal(history.commits[0].hash, committed.commit)

  const branch = await run(executor, 'git_action', { action: 'create_branch', branch: 'feature/demo' }, callCtx)
  assert.equal(branch.createdBranch, 'feature/demo')
  const switched = await run(executor, 'git_action', { action: 'switch_branch', branch: 'feature/demo' }, callCtx)
  assert.equal(switched.branch, 'feature/demo')
  const switchedBack = await run(executor, 'git_action', { action: 'switch_branch', branch: 'main' }, callCtx)
  assert.equal(switchedBack.branch, 'main')

  const remote = await run(executor, 'git_remote', {}, callCtx)
  assert.equal(remote.hasRemote, false)
  assert.equal(remote.branch, 'main')

  // Stale expectedHead is rejected by the real route.
  await expectToolError(
    run(
      executor,
      'git_action',
      { action: 'create_branch', branch: 'stale-branch', expectedHead: 'f'.repeat(40), indexDigest: statusBefore.indexDigest },
      callCtx,
    ),
    'VERSION_CONFLICT',
    409,
  )

  // --- run_command real execution ---
  const normal = await run(
    executor,
    'run_command',
    { command: `node -e "console.log(process.cwd()); console.log('hello-out')"` },
    callCtx,
  )
  assert.equal(normal.exitCode, 0, JSON.stringify(normal))
  assert.equal(normal.timedOut, false)
  assert.equal(normal.ok, true)
  assert.ok(normal.stdout.includes('hello-out'), normal.stdout)
  assert.ok(normal.stdout.includes(repo), `stdout should include project cwd: ${normal.stdout}`)
  assert.ok(typeof normal.durationMs === 'number' && normal.durationMs >= 0)

  const failing = await run(
    executor,
    'run_command',
    { command: `node -e "console.log('before-fail'); process.exit(7)"` },
    callCtx,
  )
  // Windows PowerShell maps a failing native command to exit code 1; POSIX
  // shells preserve the native 7. In both cases the failure is real, not 0.
  assert.equal(failing.exitCode, process.platform === 'win32' ? 1 : 7, JSON.stringify(failing))
  assert.equal(failing.ok, false)
  assert.equal(failing.timedOut, false)
  assert.ok(failing.stdout.includes('before-fail'), failing.stdout)

  const timedOut = await run(
    executor,
    'run_command',
    { command: `node -e "setTimeout(() => {}, 4000)"`, timeoutMs: 1000 },
    callCtx,
  )
  assert.equal(timedOut.timedOut, true, JSON.stringify(timedOut))
  assert.equal(timedOut.ok, false)

  // --- worktree create/list/use/delete ---
  const worktreeCreated = await run(executor, 'git_worktree_create', { name: 'demo-wt' }, callCtx)
  assert.equal(worktreeCreated.created, true)
  const worktree = worktreeCreated.worktree
  assert.match(worktree.id, /^wt-/)
  assert.equal(worktree.branch, 'wt/demo-wt')
  assert.ok(fs.existsSync(worktree.path))

  const worktrees = await run(executor, 'list_git_worktrees', { projectId }, callCtx)
  assert.ok(worktrees.items.some((item: any) => item.id === 'main' && item.isMain === true))
  assert.ok(worktrees.items.some((item: any) => item.id === worktree.id))

  const inWorktree = await run(
    executor,
    'run_command',
    { projectId, worktreeId: worktree.id, command: `node -e "console.log(process.cwd())"` },
    callCtx,
  )
  assert.equal(inWorktree.exitCode, 0, JSON.stringify(inWorktree))
  assert.equal(inWorktree.stdout.trim(), fs.realpathSync.native(worktree.path))

  await expectToolError(
    run(executor, 'git_worktree_delete', { worktreeId: worktree.id }, callCtx),
    'TOOL_ARGUMENT_INVALID',
    400,
  )
  const worktreeDeleted = await run(
    executor,
    'git_worktree_delete',
    { worktreeId: worktree.id, expectedHead: worktree.head },
    callCtx,
  )
  assert.equal(worktreeDeleted.removed, true)
  assert.equal(worktreeDeleted.id, worktree.id)
  const worktreesAfter = await run(executor, 'list_git_worktrees', {}, callCtx)
  assert.ok(!worktreesAfter.items.some((item: any) => item.id === worktree.id))

  // --- terminal real open/send/read/close ---
  const terminal = await run(
    executor,
    'terminal_open',
    { initialCommand: `node -e "console.log('term-hello')"` },
    callCtx,
  )
  assert.match(terminal.terminalId, /^TRM-/)
  assert.equal(typeof terminal.seq, 'number')
  assert.ok(['starting', 'running'].includes(terminal.state))

  let terminalOutput = ''
  let cursor = 0
  const deadline = Date.now() + 15_000
  while (Date.now() < deadline && !terminalOutput.includes('term-hello')) {
    await delay(150)
    const read = await run(executor, 'terminal_read', { terminalId: terminal.terminalId, after: cursor }, callCtx)
    terminalOutput += read.output ?? ''
    if (typeof read.nextCursor === 'number') cursor = read.nextCursor
  }
  assert.ok(terminalOutput.includes('term-hello'), `terminal output was: ${JSON.stringify(terminalOutput)}`)

  const sent = await run(
    executor,
    'terminal_send',
    { terminalId: terminal.terminalId, data: `node -e "console.log('term-two')"\r` },
    callCtx,
  )
  assert.equal(sent.applied, true)
  assert.equal(typeof sent.seq, 'number')
  let secondOutput = ''
  const secondDeadline = Date.now() + 15_000
  while (Date.now() < secondDeadline && !secondOutput.includes('term-two')) {
    await delay(150)
    const read = await run(executor, 'terminal_read', { terminalId: terminal.terminalId, after: cursor }, callCtx)
    secondOutput += read.output ?? ''
    if (typeof read.nextCursor === 'number') cursor = read.nextCursor
  }
  assert.ok(secondOutput.includes('term-two'), `terminal second output was: ${JSON.stringify(secondOutput)}`)

  const closed = await run(executor, 'terminal_close', { terminalId: terminal.terminalId }, callCtx)
  assert.equal(closed.terminalId, terminal.terminalId)
  assert.equal(closed.state, 'closed')

  void db
})

test('workflow and automation tools create, list, update, run and delete through real routes', async (context) => {
  const { app, executor, root, db } = await setup(context, 'relay-tools-orchestration-')
  const conversation = await createEmptyConversation(app)
  const callCtx = ctx(conversation.id)
  const repo = createTempGitRepo(root, 'repo-orchestration')
  const createdProject = await run(
    executor,
    'create_project',
    { code: 'ORCH', name: 'Orchestration Repo', path: repo, allowedHarnesses: ['PI'] },
    callCtx,
  )
  const projectId = createdProject.project.id as string
  const owner = { kind: 'engine', id: 'eng-pi', version: 1 }

  const createdWorkflow = await run(
    executor,
    'create_workflow',
    {
      name: '只读巡检编排',
      owner,
      projectIds: [projectId],
      goal: '检查仓库状态',
      steps: [
        {
          id: 'INV',
          title: '调查仓库',
          owner,
          projectId,
          output: '给出只读调查结论',
          dependsOn: [],
          gate: false,
        },
      ],
    },
    callCtx,
  )
  const workflow = createdWorkflow.workflow
  assert.match(workflow.id, /^WF-/)
  assert.equal(workflow.version, 1)
  assert.equal(workflow.state, 'ready')
  assert.equal(workflow.steps.length, 1)

  const workflows = await run(executor, 'list_workflows', {}, callCtx)
  assert.ok(workflows.items.some((item: any) => item.id === workflow.id))
  assert.equal(workflows.items.find((item: any) => item.id === workflow.id).stepCount, 1)

  // Invalid workflow graph is rejected by the real backend graph validation.
  await expectToolError(
    run(
      executor,
      'create_workflow',
      {
        name: '空编排',
        owner,
        projectIds: [projectId],
        steps: [],
      },
      callCtx,
    ),
    'WORKFLOW_GRAPH_INVALID',
    422,
  )

  const updatedWorkflow = await run(
    executor,
    'update_workflow',
    { workflowId: workflow.id, name: '只读巡检编排 v2' },
    callCtx,
  )
  assert.equal(updatedWorkflow.workflow.version, 2)
  assert.equal(updatedWorkflow.workflow.name, '只读巡检编排 v2')

  const ranWorkflow = await run(executor, 'run_workflow', { workflowId: workflow.id }, callCtx)
  assert.match(ranWorkflow.runId, /^WF-R-/)
  assert.equal(ranWorkflow.preview, false)
  assert.equal(ranWorkflow.executionMode, 'scheduler')
  assert.ok(['queued', 'running'].includes(ranWorkflow.state), String(ranWorkflow.state))
  assert.equal(ranWorkflow.steps.length, 1)

  const workflowRun = await run(executor, 'get_workflow_run', { runId: ranWorkflow.runId }, callCtx)
  assert.equal(workflowRun.runId, ranWorkflow.runId)
  assert.equal(workflowRun.workflowId, workflow.id)
  assert.ok(typeof workflowRun.state === 'string' && workflowRun.state.length > 0)
  assert.equal(workflowRun.steps.length, 1)
  assert.equal(workflowRun.steps[0].stepId, 'INV')

  // Invalid action is rejected by schema, not executed.
  await expectToolError(
    run(executor, 'workflow_run_action', { runId: ranWorkflow.runId, action: 'explode' }, callCtx),
    'TOOL_ARGUMENT_INVALID',
    400,
  )

  // --- Automation create/list/update/preview run/delete ---
  const createdAutomation = await run(
    executor,
    'create_automation',
    {
      name: '手动巡检任务',
      owner,
      projectIds: [projectId],
      instruction: '检查仓库状态并汇总',
      schedule: 'manual',
      at: '09:00',
      timeZone: 'UTC',
      enabled: true,
    },
    callCtx,
  )
  const automation = createdAutomation.automation
  assert.match(automation.id, /^AU-/)
  assert.equal(automation.version, 1)
  assert.equal(automation.nextRunAt, null)
  assert.equal(automation.enabled, true)

  const automations = await run(executor, 'list_automations', {}, callCtx)
  assert.ok(automations.items.some((item: any) => item.id === automation.id))

  const updatedAutomation = await run(
    executor,
    'update_automation',
    { automationId: automation.id, name: '手动巡检任务 v2' },
    callCtx,
  )
  assert.equal(updatedAutomation.automation.version, 2)
  assert.equal(updatedAutomation.automation.name, '手动巡检任务 v2')

  const previewRun = await run(
    executor,
    'run_automation',
    { automationId: automation.id, dryRun: true, now: '2026-12-24T01:30:00.000Z' },
    callCtx,
  )
  assert.equal(previewRun.state, 'previewed')
  assert.equal(previewRun.preview, true)
  assert.equal(previewRun.conversationId, null)

  // Omitted dryRun means formal run (dryRun:false) through the real scheduler.
  const formalRun = await run(
    executor,
    'run_automation',
    { automationId: automation.id, now: '2026-12-24T02:30:00.000Z' },
    callCtx,
  )
  assert.equal(formalRun.preview, false)
  assert.match(formalRun.runId, /^AR-/)
  assert.ok(typeof formalRun.state === 'string' && formalRun.state.length > 0)
  if (formalRun.state !== 'failed') {
    assert.match(String(formalRun.conversationId), /^CNV-/)
  }

  // Disabled automation cannot be run formally; error is real and no fake run.
  const disabledAutomation = await run(
    executor,
    'update_automation',
    { automationId: automation.id, enabled: false },
    callCtx,
  )
  assert.equal(disabledAutomation.automation.enabled, false)
  await expectToolError(
    run(
      executor,
      'run_automation',
      { automationId: automation.id, now: '2026-12-24T03:30:00.000Z' },
      callCtx,
    ),
    'INVALID_STATE_TRANSITION',
    422,
  )

  // Delete a separate idle automation so an in-flight formal run cannot block cleanup.
  const idleCreated = await run(
    executor,
    'create_automation',
    {
      name: '待删除任务',
      owner,
      projectIds: [projectId],
      instruction: '永不执行',
      schedule: 'manual',
      at: '10:00',
      timeZone: 'UTC',
      enabled: true,
    },
    callCtx,
  )
  const idleId = idleCreated.automation.id as string
  await run(
    executor,
    'update_automation',
    { automationId: idleId, enabled: false },
    callCtx,
  )
  const deleted = await run(executor, 'delete_automation', { automationId: idleId }, callCtx)
  assert.equal(deleted.removed, true)
  const gone = db.prepare('SELECT 1 AS ok FROM studio_automations WHERE id = ?').get(idleId) as
    | { ok: number }
    | undefined
  assert.equal(gone, undefined)
  void db
})

test('browser, SSH and Forge tools surface real policy/permission errors instead of faking success', async (context) => {
  const { app, executor, root, db } = await setup(context, 'relay-tools-boundaries-')
  const conversation = await createEmptyConversation(app)
  const callCtx = ctx(conversation.id)
  const repo = createTempGitRepo(root, 'repo-member')
  const foreignRepo = createTempGitRepo(root, 'repo-foreign-ssh')
  const created = await run(executor, 'create_project', { code: 'MEM', path: repo }, callCtx)
  const foreign = await run(
    executor,
    'create_project',
    { code: 'OUT', path: foreignRepo, attachToConversation: false },
    callCtx,
  )
  const projectId = created.project.id as string
  const foreignId = foreign.project.id as string

  // Browser: loopback/private URL is blocked by real policy before any launch.
  await expectToolError(
    run(executor, 'browser_open', { url: 'http://127.0.0.1:9/' }, callCtx),
    'VALIDATION_ERROR',
    400,
  )
  await expectToolError(
    run(executor, 'browser_open', { url: 'http://169.254.169.254/latest/meta-data/' }, callCtx),
    'VALIDATION_ERROR',
    400,
  )
  await expectToolError(
    run(executor, 'browser_open', { url: 'http://127.0.0.1:9/', projectId: foreignId }, callCtx),
    'TOOL_SCOPE_DENIED',
    403,
  )
  await expectToolError(
    run(executor, 'browser_action', { browserId: 'BRW-NOPE', action: 'navigate', url: 'https://example.com' }, callCtx),
    'RESOURCE_NOT_FOUND',
    404,
  )

  // SSH: listing hosts is real and empty; unknown host operations are real 404s.
  const hosts = await run(executor, 'ssh_list_hosts', {}, callCtx)
  assert.ok(Array.isArray(hosts.items))
  await expectToolError(
    run(executor, 'ssh_list_projects', { hostId: 'SSH-NOPE' }, callCtx),
    'RESOURCE_NOT_FOUND',
    404,
  )
  await expectToolError(
    run(executor, 'ssh_exec', { hostId: 'SSH-NOPE', command: 'echo hi' }, callCtx),
    'RESOURCE_NOT_FOUND',
    404,
  )
  await expectToolError(
    run(executor, 'ssh_list_files', { hostId: 'SSH-NOPE' }, callCtx),
    'RESOURCE_NOT_FOUND',
    404,
  )
  await expectToolError(
    run(executor, 'ssh_read_file', { hostId: 'SSH-NOPE', path: '/etc/hosts' }, callCtx),
    'RESOURCE_NOT_FOUND',
    404,
  )
  await expectToolError(
    run(executor, 'ssh_git_status', { hostId: 'SSH-NOPE' }, callCtx),
    'RESOURCE_NOT_FOUND',
    404,
  )
  await expectToolError(
    run(
      executor,
      'ssh_write_file',
      { hostId: 'SSH-NOPE', path: 'a.txt', content: 'x', confirm: true },
      callCtx,
    ),
    'TOOL_ARGUMENT_INVALID',
    400,
  )
  await expectToolError(
    run(
      executor,
      'ssh_start_task',
      { projectId: 'SSHPRJ-NOPE', engine: 'shell', prompt: 'echo hi' },
      callCtx,
    ),
    'RESOURCE_NOT_FOUND',
    404,
  )

  // Forge: status is a real read; project-scoped tools reject non-members before CLI use.
  const forgeStatus = await run(executor, 'forge_status', {}, callCtx)
  assert.equal(typeof forgeStatus, 'object')
  assert.ok(forgeStatus && typeof forgeStatus === 'object' && 'available' in (forgeStatus as object))
  assert.ok(forgeStatus.clis && typeof forgeStatus.clis === 'object')

  await expectToolError(
    run(executor, 'forge_read_issue', { url: 'https://github.com/org/repo/issues/1', projectId: foreignId }, callCtx),
    'TOOL_SCOPE_DENIED',
    403,
  )
  await expectToolError(
    run(executor, 'forge_checks', { projectId: foreignId }, callCtx),
    'TOOL_SCOPE_DENIED',
    403,
  )
  await expectToolError(
    run(executor, 'forge_create_pr', { projectId: foreignId, title: 'x', body: 'y' }, callCtx),
    'TOOL_SCOPE_DENIED',
    403,
  )
  // Schema-level rejection happens before the handler: confirm cannot be smuggled.
  await expectToolError(
    run(
      executor,
      'forge_create_pr',
      { projectId, title: 'x', body: 'y', confirm: true },
      callCtx,
    ),
    'TOOL_ARGUMENT_INVALID',
    400,
  )
  // Invalid URL is rejected by the real route/service without invoking a successful PR.
  await expectToolError(
    run(
      executor,
      'forge_read_issue',
      { url: 'not-a-url', projectId },
      callCtx,
    ),
  )
  void db
})

test('executor authenticates as operator with configured authToken and never leaks it', async (context) => {
  const root = makeTempDir('relay-tools-auth-')
  const token = 'super-secret-operator-token-1234567890'
  const instance = await createTestApp(root, { authToken: token })
  context.after(instance.close)
  const catalog = createStudioSessionToolCatalog({
    app: instance.app,
    services: instance.services,
  })
  const created = await instance.app.inject({
    method: 'POST',
    url: '/api/v1/studio/conversations',
    headers: { authorization: `Bearer ${token}`, 'idempotency-key': key('conv-auth') },
    payload: {},
  })
  assert.equal(created.statusCode, 201, created.body)
  const conversationId = created.json().data.conversation.id as string
  const callCtx = ctx(conversationId)

  const overview = await catalog.executor.execute('get_overview', {}, callCtx)
  assert.equal((overview as any).conversation.id, conversationId)
  const repo = createTempGitRepo(root, 'repo-auth')
  const createdProject = await catalog.executor.execute(
    'create_project',
    { code: 'AUTH', path: repo },
    callCtx,
  )
  assert.equal((createdProject as any).attached, true)

  const command = await catalog.executor.execute(
    'run_command',
    { command: `node -e "console.log(process.env.RELAY_AUTH_TOKEN || 'NO_TOKEN')"` },
    callCtx,
  )
  assert.equal((command as any).exitCode, 0, JSON.stringify(command))
  assert.ok((command as any).stdout.includes('NO_TOKEN'), (command as any).stdout)
  assert.ok(!JSON.stringify(command).includes(token), 'command output must not contain auth token')

  const missing = await expectToolError(
    catalog.executor.execute('read_file', { path: 'does-not-exist.txt' }, callCtx),
    'RESOURCE_NOT_FOUND',
    404,
  )
  assert.ok(!JSON.stringify({ message: missing.message, details: missing.details }).includes(token))
})
