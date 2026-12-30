import assert from 'node:assert/strict'
import path from 'node:path'
import test from 'node:test'
import Fastify, { type FastifyInstance } from 'fastify'
import { RelayDatabase } from '../src/db.js'
import { ApiError, sendError } from '../src/errors.js'
import { ensureCatalogAdminSchema } from '../src/studio/catalog-admin.js'
import { ensureStudioSkillSchema } from '../src/studio/skills.js'
import { ensureStudioSpaceSchema } from '../src/studio/spaces.js'
import { ensureStudioWorkflowSchema } from '../src/studio/workflows.js'
import {
  redactSearchText,
  registerStudioSearchRoutes,
  SEARCH_DEFAULT_LIMIT,
  type StudioSearchItem,
  type StudioSearchResponse,
} from '../src/studio/search-routes.js'
import { OPENCODE_GO_MODEL_ID } from '../src/studio/opencode-go.js'
import { makeTempDir } from './helper.js'

const BASE_TIME = '2026-12-25T08:00:00.000Z'

interface Fixture {
  app: FastifyInstance
  db: RelayDatabase
}

async function createFixture(): Promise<Fixture> {
  const root = makeTempDir('relay-studio-search-')
  const db = new RelayDatabase(path.join(root, 'search.db'))
  // Lazily created Studio tables must exist exactly like in the running app.
  ensureCatalogAdminSchema(db)
  ensureStudioSkillSchema(db)
  ensureStudioSpaceSchema(db)
  ensureStudioWorkflowSchema(db)

  const app = Fastify({ logger: false })
  app.setErrorHandler((error, _request, reply) => {
    if (error instanceof ApiError) return sendError(reply, error)
    throw error
  })
  registerStudioSearchRoutes(app, { db }, '/api/v1')
  await app.ready()
  seedFixture(db)
  return { app, db }
}

function seedFixture(db: RelayDatabase): void {
  const insertProject = db.prepare(
    `INSERT INTO projects(
       id, code, name, name_en, path, branch, writer_lock, allowed_harnesses_json, worktree_root,
       auto_cross_review, policy, policy_en, last_commit, last_activity, created_at, updated_at
     ) VALUES (?, ?, ?, ?, ?, ?, NULL, '["PI"]', ?, 0, '', '', 'abc123', ?, ?, ?)`,
  )
  insertProject.run(
    'PRJ-ORD',
    'ORDERS',
    '订单系统',
    'Orders Hub',
    'C:\\secret-root\\orders',
    'main',
    'C:\\secret-root\\worktrees',
    BASE_TIME,
    BASE_TIME,
    BASE_TIME,
  )
  insertProject.run(
    'PRJ-PAY',
    'PAY',
    '支付网关',
    'Payments Gateway',
    'C:\\secret-root\\pay',
    'release',
    'C:\\secret-root\\worktrees',
    BASE_TIME,
    BASE_TIME,
    BASE_TIME,
  )
  insertProject.run(
    'PRJ-SPECIAL',
    'SPECIAL',
    '100%_完成',
    '100%_Done',
    'C:\\secret-root\\special',
    'main',
    'C:\\secret-root\\worktrees',
    BASE_TIME,
    BASE_TIME,
    BASE_TIME,
  )
  for (let index = 0; index < 12; index += 1) {
    const suffix = String(index).padStart(2, '0')
    insertProject.run(
      `PRJ-LIMIT-${suffix}`,
      `LIMIT-${suffix}`,
      index === 0 ? 'limit project' : `Limit Project ${suffix}`,
      index === 0 ? 'EXACT limit project' : `Limit Project EN ${suffix}`,
      `C:\\secret-root\\limit-${suffix}`,
      'main',
      'C:\\secret-root\\worktrees',
      BASE_TIME,
      `2026-12-25T08:00:${suffix}.000Z`,
      `2026-12-25T08:00:${suffix}.000Z`,
    )
  }

  const insertSpace = db.prepare(
    `INSERT INTO studio_spaces(
       id, name, exchange_parent_dir, exchange_dir, version, archived_at, created_at, updated_at
     ) VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
  )
  insertSpace.run(
    'SPC-ALPHA',
    '协作空间 Alpha Space',
    'C:\\spaces\\alpha',
    'C:\\spaces\\alpha\\exchange',
    2,
    null,
    BASE_TIME,
    '2026-12-25T08:10:00.000Z',
  )
  insertSpace.run(
    'SPC-OLDLINK',
    '旧空间 Legacy Archive',
    'C:\\spaces\\old',
    'C:\\spaces\\old\\exchange',
    1,
    '2026-12-24T08:00:00.000Z',
    BASE_TIME,
    '2026-12-24T08:00:00.000Z',
  )

  const insertConversation = db.prepare(
    `INSERT INTO work_conversations(
       id, code, title, title_en, space_id, primary_project_id, kind, state, revision,
       active_mission_id, created_at, updated_at, archived_at, canceled_at
     ) VALUES (?, ?, ?, ?, ?, ?, 'solo', ?, 0, NULL, ?, ?, NULL, NULL)`,
  )
  insertConversation.run(
    'CNV-PAY',
    'cnv-pay',
    '修复支付超时 Bug',
    'Fix payment timeout bug',
    'SPC-ALPHA',
    'PRJ-PAY',
    'active',
    BASE_TIME,
    '2026-12-25T09:00:00.000Z',
  )
  insertConversation.run(
    'CNV-SUMMARY',
    'cnv-summary',
    '发布前检查清单',
    'Release checklist',
    null,
    'PRJ-ORD',
    'active',
    BASE_TIME,
    '2026-12-25T09:05:00.000Z',
  )
  insertConversation.run(
    'CNV-SECRET',
    'cnv-secret',
    '检查 sk-live-abcdef123456 配置',
    'Inspect sk-live-abcdef123456 settings',
    null,
    'PRJ-ORD',
    'active',
    BASE_TIME,
    '2026-12-25T09:10:00.000Z',
  )
  insertConversation.run(
    'CNV-ARCHIVED',
    'cnv-archived',
    '已归档的支付总结',
    'Archived payment recap',
    null,
    'PRJ-PAY',
    'archived',
    BASE_TIME,
    '2026-12-25T09:15:00.000Z',
  )

  const insertItem = db.prepare(
    `INSERT INTO work_conversation_items(
       id, work_conversation_id, seq, kind, source_type, source_id, source_key, author_ref,
       body, payload_json, item_revision, created_at, updated_at
     ) VALUES (?, ?, ?, 'message', ?, ?, ?, 'user:local', ?, '{}', 1, ?, ?)`,
  )
  insertItem.run(
    'ITM-PRIVATE',
    'CNV-PAY',
    1,
    'user_input',
    'IN-PRIVATE',
    'input:private',
    'PRIVATE-USER-TEXT-ONLY',
    BASE_TIME,
    BASE_TIME,
  )
  insertItem.run(
    'ITM-PUBLIC-1',
    'CNV-SUMMARY',
    1,
    'user_input',
    'IN-SUMMARY',
    'input:summary',
    '帮我核对外部消息内容',
    BASE_TIME,
    BASE_TIME,
  )
  insertItem.run(
    'ITM-PUBLIC-2',
    'CNV-SUMMARY',
    2,
    'studio_reply',
    'GEN-PUBLIC-1',
    'studio:generation:GEN-PUBLIC-1',
    '公开摘要关键字：已完成订单核对。',
    BASE_TIME,
    BASE_TIME,
  )
  insertItem.run(
    'ITM-SUMMARY-OLD',
    'CNV-SUMMARY',
    3,
    'user_input',
    'IN-SUMMARY-2',
    'input:summary-2',
    '旧摘要不应被搜索到：OLD-PRIVATE-BODY',
    BASE_TIME,
    BASE_TIME,
  )
  insertItem.run(
    'ITM-SECRET-REPLY',
    'CNV-SECRET',
    1,
    'studio_reply',
    'GEN-SECRET',
    'studio:generation:GEN-SECRET',
    '已检查 Authorization: Bearer supersecretvalue12345 配置',
    BASE_TIME,
    BASE_TIME,
  )

  const insertProvider = db.prepare(
    `INSERT INTO studio_providers(
       id, name, protocol, endpoint, credential_ref, enabled, version, created_at, updated_at
     ) VALUES (?, ?, ?, ?, ?, ?, 1, ?, ?)`,
  )
  insertProvider.run(
    'prov-real',
    'Acme Real',
    'openai-compatible',
    'https://user:pass@api.example.test/v1',
    'sk-provider-credential-should-never-leak',
    1,
    BASE_TIME,
    BASE_TIME,
  )
  insertProvider.run('opencode-go', 'OpenCode Go', 'openai-compatible', '', null, 1, BASE_TIME, BASE_TIME)
  insertProvider.run('fixture', 'Fixture Demo', 'fixture', 'fixture://chat', null, 1, BASE_TIME, BASE_TIME)

  const insertModel = db.prepare(
    `INSERT INTO studio_models(
       id, version, provider, remote_model, endpoint_ref, credential_ref, limits_json, probe_json,
       enabled, updated_at
     ) VALUES (?, 1, ?, ?, ?, ?, ?, ?, ?, ?)`,
  )
  insertModel.run(
    'mdl-real',
    'prov-real',
    'gpt-5-real',
    'https://user:pass@api.example.test/v1',
    'sk-model-credential-should-never-leak',
    JSON.stringify({ name: '真实模型 Alpha' }),
    JSON.stringify({ state: 'ok', source: 'provider' }),
    1,
    BASE_TIME,
  )
  insertModel.run(
    OPENCODE_GO_MODEL_ID,
    'opencode-go',
    'deepseek-v4.1-flash',
    '',
    null,
    JSON.stringify({ name: 'DeepSeek V4.1 Flash' }),
    JSON.stringify({ state: 'ok' }),
    1,
    BASE_TIME,
  )
  insertModel.run(
    'mdl-chat',
    'fixture',
    'fixture-chat',
    'fixture://chat',
    null,
    JSON.stringify({ name: '通用对话' }),
    JSON.stringify({ state: 'ok', source: 'fixture' }),
    1,
    BASE_TIME,
  )

  const insertTarget = db.prepare(
    `INSERT INTO studio_targets(
       id, kind, version, name, bio, custom_agent_id, model_ids_json, default_model_id,
       template_ref, config_json, enabled, updated_at
     ) VALUES (?, ?, 1, ?, ?, NULL, ?, ?, NULL, ?, ?, ?)`,
  )
  insertTarget.run(
    'mdl-real',
    'model',
    '真实模型 Alpha',
    '自定义模型 · Acme Real · gpt-5-real',
    JSON.stringify(['mdl-real']),
    'mdl-real',
    JSON.stringify({ routes: ['reply'], instructions: 'SECRET-TARGET-INSTRUCTIONS' }),
    1,
    BASE_TIME,
  )
  insertTarget.run(
    OPENCODE_GO_MODEL_ID,
    'model',
    'OpenCode Go DeepSeek',
    'OpenCode Go · 本机登录 · 云端生成',
    JSON.stringify([OPENCODE_GO_MODEL_ID]),
    OPENCODE_GO_MODEL_ID,
    JSON.stringify({ routes: ['reply'] }),
    1,
    BASE_TIME,
  )
  insertTarget.run(
    'mdl-chat',
    'model',
    '通用对话',
    '本地模型对话目标（fixture 适配器）',
    JSON.stringify(['mdl-chat']),
    'mdl-chat',
    JSON.stringify({ routes: ['reply'] }),
    1,
    BASE_TIME,
  )
  insertTarget.run(
    'ag-real',
    'agent',
    '真实助手',
    '用于生产排查的 Agent',
    JSON.stringify(['mdl-real']),
    'mdl-real',
    JSON.stringify({ harness: 'DSH', apiKey: 'sk-target-config-secret-123456' }),
    1,
    BASE_TIME,
  )
  insertTarget.run(
    'bot-demo',
    'bot',
    '演示机器人',
    '仅演示的本地 Bot',
    JSON.stringify(['mdl-chat']),
    'mdl-chat',
    JSON.stringify({}),
    1,
    BASE_TIME,
  )
  insertTarget.run(
    'matrix',
    'team',
    'Matrix 协作',
    '协调员：真实多仓工程协作',
    JSON.stringify([]),
    null,
    JSON.stringify({}),
    1,
    BASE_TIME,
  )

  const insertProfile = db.prepare(
    `INSERT INTO studio_profiles(
       id, kind, name, bio, instructions, glyph, harness, model_id, reasoning_effort, template,
       tools_json, project_ids_json, command, args_json, cwd, permission, enabled, version,
       created_at, updated_at
     ) VALUES (?, ?, ?, ?, ?, NULL, ?, ?, NULL, NULL, '[]', '[]', NULL, '[]', NULL, ?, ?, ?, ?, ?)`,
  )
  insertProfile.run(
    'prof-1',
    'agent',
    '档案助手',
    '安全审计档案角色',
    'SECRET-PROFILE-INSTRUCTIONS',
    'DSH',
    'mdl-real',
    'ask',
    1,
    2,
    BASE_TIME,
    BASE_TIME,
  )
  insertProfile.run(
    'prof-disabled',
    'bot',
    '停用机器人',
    '已停用的 Bot 档案',
    null,
    null,
    'mdl-real',
    null,
    0,
    1,
    BASE_TIME,
    BASE_TIME,
  )

  const insertSkill = db.prepare(
    `INSERT INTO studio_skills(
       id, version, key, name, description, body, origin, enabled, project_id, target_json,
       metadata_json, created_at, updated_at
     ) VALUES (?, 1, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  )
  insertSkill.run(
    'SK-CUSTOM',
    'custom-alpha',
    '订单审查 Custom Alpha',
    '检查 中文关键字 order review',
    'SECRET-SKILL-BODY-SHOULD-NOT-LEAK',
    'import',
    1,
    'PRJ-ORD',
    null,
    JSON.stringify({ secret: 'sk-skill-metadata-secret-123456' }),
    BASE_TIME,
    BASE_TIME,
  )
  insertSkill.run(
    'SK-OFF',
    'disabled-beta',
    '停用技能 Disabled Beta',
    '不应启用的 beta 技能',
    'SECRET-DISABLED-SKILL-BODY',
    'local',
    0,
    null,
    JSON.stringify({ kind: 'agent', id: 'ag-real', version: 1 }),
    '{}',
    BASE_TIME,
    BASE_TIME,
  )

  const insertAutomation = db.prepare(
    `INSERT INTO studio_automations(
       id, name, owner_json, space_id, project_ids_json, instruction, schedule, at_time, weekday,
       time_zone, enabled, precheck_json, timeout_sec, reuse, version, next_run_at, last_run_at,
       created_at, updated_at
     ) VALUES (?, ?, '{}', NULL, '[]', ?, ?, ?, ?, ?, ?, NULL, 60, 0, 1, ?, NULL, ?, ?)`,
  )
  insertAutomation.run(
    'AUTO-WEEKLY',
    '每周发布提醒 Weekly Release',
    'SECRET-AUTOMATION-INSTRUCTION',
    'weekly',
    '09:30',
    1,
    'Asia/Shanghai',
    1,
    '2026-12-28T01:30:00.000Z',
    BASE_TIME,
    '2026-12-25T08:20:00.000Z',
  )
  insertAutomation.run(
    'AUTO-PAUSED',
    '暂停巡检 Paused Audit',
    'SECRET-PAUSED-INSTRUCTION',
    'daily',
    '08:00',
    null,
    'UTC',
    0,
    null,
    BASE_TIME,
    '2026-12-25T08:15:00.000Z',
  )

  const insertWorkflow = db.prepare(
    `INSERT INTO studio_workflows(
       id, name, owner_json, space_id, project_ids_json, goal, steps_json, version, state,
       created_at, updated_at
     ) VALUES (?, ?, '{}', NULL, '[]', ?, ?, 1, ?, ?, ?)`,
  )
  insertWorkflow.run(
    'WF-RELEASE',
    '发布流水线 Release Pipeline',
    'SECRET-WORKFLOW-GOAL',
    JSON.stringify([{ id: 'prepare' }, { id: 'ship' }]),
    'ready',
    BASE_TIME,
    '2026-12-25T08:30:00.000Z',
  )
  insertWorkflow.run(
    'WF-NIGHTLY',
    '夜间检查 Nightly Check',
    'SECRET-NIGHTLY-GOAL',
    JSON.stringify([{ id: 'scan' }]),
    'running',
    BASE_TIME,
    '2026-12-25T08:35:00.000Z',
  )

  const insertRun = db.prepare(
    `INSERT INTO studio_workflow_runs(
       id, workflow_id, conversation_id, goal, space_id, space_version, definition_version,
       scope_json, workers_json, approval, execute, preview, preview_reason, state, revision,
       steps_json, summary, error, created_at, updated_at, started_at, ended_at
     ) VALUES (?, ?, ?, ?, NULL, NULL, 1, '{}', '{}', 'auto', 0, 0, NULL, ?, 1, '[]', ?, ?, ?, ?, ?, NULL)`,
  )
  insertRun.run(
    'RUN-RELEASE-1',
    'WF-RELEASE',
    'CNV-SUMMARY',
    'SECRET-RUN-GOAL',
    'completed',
    'SECRET-RUN-SUMMARY',
    'SECRET-RUN-ERROR',
    BASE_TIME,
    '2026-12-25T08:40:00.000Z',
    BASE_TIME,
  )
  insertRun.run(
    'RUN-NIGHTLY-2',
    'WF-NIGHTLY',
    'CNV-PAY',
    'SECRET-RUN-GOAL-2',
    'running',
    null,
    null,
    BASE_TIME,
    '2026-12-25T08:45:00.000Z',
    BASE_TIME,
  )
  insertRun.run(
    'RUN-ORPHAN-3',
    null,
    'CNV-PAY',
    'SECRET-RUN-GOAL-3',
    'failed',
    null,
    null,
    BASE_TIME,
    '2026-12-25T08:50:00.000Z',
    BASE_TIME,
  )
}

async function search(
  app: FastifyInstance,
  query: string,
): Promise<{ statusCode: number; body: string; data: StudioSearchResponse }> {
  const response = await app.inject({ method: 'GET', url: `/api/v1/studio/search${query}` })
  return { statusCode: response.statusCode, body: response.body, data: response.json().data }
}

function group(
  response: StudioSearchResponse,
  type: string,
): StudioSearchItem[] {
  return response.groups.find((entry) => entry.type === type)?.items ?? []
}

test('Studio search returns real grouped objects with safe metadata', async (t) => {
  const fixture = await createFixture()
  t.after(async () => {
    await fixture.app.close()
    fixture.db.close()
  })
  const { app } = fixture

  await t.test('empty query returns empty groups without touching rows', async () => {
    const empty = await search(app, '')
    assert.equal(empty.statusCode, 200)
    assert.deepEqual(empty.data.groups, [])
    assert.equal(empty.data.total, 0)
    assert.equal(empty.data.limit, SEARCH_DEFAULT_LIMIT)

    const whitespace = await search(app, '?q=%20%20%20')
    assert.equal(whitespace.statusCode, 200)
    assert.equal(whitespace.data.total, 0)
    assert.deepEqual(whitespace.data.groups, [])
  })

  await t.test('validates query q and limit bounds', async () => {
    const longQuery = await search(app, `?q=${'a'.repeat(101)}`)
    assert.equal(longQuery.statusCode, 400)
    const zero = await search(app, '?q=pay&limit=0')
    assert.equal(zero.statusCode, 400)
    const tooMany = await search(app, '?q=pay&limit=21')
    assert.equal(tooMany.statusCode, 400)
    const unknown = await search(app, '?q=pay&foo=bar')
    assert.equal(unknown.statusCode, 400)
  })

  await t.test('Chinese and English searches are case-insensitive and grouped', async () => {
    const chinese = await search(app, `?q=${encodeURIComponent('支付')}`)
    assert.equal(chinese.statusCode, 200)
    assert.ok(group(chinese.data, 'conversations').some((item) => item.id === 'CNV-PAY'))
    assert.ok(group(chinese.data, 'projects').some((item) => item.id === 'PRJ-PAY'))

    const english = await search(app, '?q=FIX%20PAYMENT')
    assert.ok(group(english.data, 'conversations').some((item) => item.id === 'CNV-PAY'))
    const englishItem = group(english.data, 'conversations').find((item) => item.id === 'CNV-PAY')
    assert.equal(englishItem?.typeLabel, '会话')
    assert.equal(englishItem?.detail, 'PAY · 协作空间 Alpha Space')
    assert.equal(englishItem?.summaryId, null)
    assert.equal(englishItem?.summary, '')

    const archived = await search(app, '?q=archived%20payment')
    assert.equal(group(archived.data, 'conversations').length, 0)
  })

  await t.test('conversation search only uses the latest public reply summary', async () => {
    const summary = await search(app, `?q=${encodeURIComponent('公开摘要关键字')}`)
    const items = group(summary.data, 'conversations')
    assert.deepEqual(items.map((item) => item.id), ['CNV-SUMMARY'])
    assert.equal(items[0]?.summaryId, 'ITM-PUBLIC-2')

    const privateUserText = await search(app, '?q=PRIVATE-USER-TEXT-ONLY')
    assert.equal(privateUserText.data.total, 0)
    assert.ok(!privateUserText.body.includes('PRIVATE-USER-TEXT-ONLY'))

    const oldSummary = await search(app, '?q=OLD-PRIVATE-BODY')
    assert.equal(oldSummary.data.total, 0)
    assert.ok(!oldSummary.body.includes('OLD-PRIVATE-BODY'))
  })

  await t.test('special LIKE characters and quotes are treated literally', async () => {
    const percent = await search(app, '?q=%25_')
    assert.equal(percent.statusCode, 200)
    const projects = group(percent.data, 'projects')
    assert.deepEqual(projects.map((item) => item.id), ['PRJ-SPECIAL'])
    // Not every project matched the wildcard.
    assert.ok(percent.data.total < 5)

    const underscore = await search(app, '?q=_')
    const underscoreProjects = group(underscore.data, 'projects')
    assert.ok(underscoreProjects.some((item) => item.id === 'PRJ-SPECIAL'))
    assert.ok(!underscoreProjects.some((item) => item.id === 'PRJ-ORD'))

    const quote = await search(app, `?q=${encodeURIComponent("' OR 1=1 --")}`)
    assert.equal(quote.statusCode, 200)
    assert.equal(quote.data.total, 0)

    const markup = await search(app, `?q=${encodeURIComponent('<script>alert(1)</script>')}`)
    assert.equal(markup.statusCode, 200)
    assert.equal(markup.data.total, 0)
    assert.ok(!markup.body.includes('"query"'))
  })

  await t.test('targets and profiles distinguish demo, real and OpenCode Go', async () => {
    const models = await search(app, `?q=${encodeURIComponent('模型')}`)
    const targets = group(models.data, 'targets')
    const real = targets.find((item) => item.id === 'mdl-real')
    assert.ok(real, 'real model target must be present')
    assert.equal(real.source, 'real')
    assert.equal(real.sourceLabel, 'API')
    assert.equal(real.targetKey, 'model:mdl-real:1')
    assert.equal(real.targetKind, 'model')
    assert.equal(real.enabled, true)
    assert.ok(!models.body.includes('SECRET-TARGET-INSTRUCTIONS'))
    assert.ok(!models.body.includes('sk-model-credential-should-never-leak'))
    assert.ok(!models.body.includes('sk-provider-credential-should-never-leak'))
    assert.ok(!models.body.includes('user:pass'))

    const byId = await search(app, '?q=opencode-go')
    const goTarget = group(byId.data, 'targets').find((item) => item.id === OPENCODE_GO_MODEL_ID)
    assert.ok(goTarget)
    assert.equal(goTarget.source, 'opencode-go')
    assert.equal(goTarget.sourceLabel, 'OpenCode Go')

    const demo = await search(app, `?q=${encodeURIComponent('演示机器人')}`)
    const demoItem = group(demo.data, 'targets').find((item) => item.id === 'bot-demo')
    assert.ok(demoItem)
    assert.equal(demoItem.source, 'demo')
    assert.equal(demoItem.sourceLabel, '离线模板')
    assert.equal(demoItem.targetKind, 'bot')

    const matrix = await search(app, `?q=${encodeURIComponent('Matrix 协作')}`)
    const matrixItem = group(matrix.data, 'targets').find((item) => item.id === 'matrix')
    assert.ok(matrixItem)
    assert.equal(matrixItem.source, 'real')
    assert.equal(matrixItem.targetKind, 'team')

    const profile = await search(app, `?q=${encodeURIComponent('档案助手')}`)
    const profileItem = group(profile.data, 'targets').find((item) => item.id === 'prof-1')
    assert.ok(profileItem)
    assert.equal(profileItem.origin, 'profile')
    assert.equal(profileItem.targetKind, 'agent')
    assert.equal(profileItem.version, 2)
    assert.equal(profileItem.source, 'real')
    assert.ok(!profile.body.includes('SECRET-PROFILE-INSTRUCTIONS'))

    const disabled = await search(app, `?q=${encodeURIComponent('停用机器人')}`)
    const disabledItem = group(disabled.data, 'targets').find((item) => item.id === 'prof-disabled')
    assert.ok(disabledItem)
    assert.equal(disabledItem.enabled, false)
    assert.match(disabledItem.status, /已停用/)

    const realAgent = await search(app, `?q=${encodeURIComponent('真实助手')}`)
    const agentItem = group(realAgent.data, 'targets').find((item) => item.id === 'ag-real')
    assert.ok(agentItem)
    assert.equal(agentItem.source, 'real')
    assert.equal(agentItem.harness, 'DSH')
    assert.ok(!realAgent.body.includes('sk-target-config-secret-123456'))
  })

  await t.test('skills expose enabled, scope and descriptions but never bodies', async () => {
    const alpha = await search(app, `?q=${encodeURIComponent('订单审查')}`)
    const skill = group(alpha.data, 'skills').find((item) => item.id === 'SK-CUSTOM')
    assert.ok(skill)
    assert.equal(skill.key, 'custom-alpha')
    assert.equal(skill.enabled, true)
    assert.equal(skill.scope, 'project')
    assert.equal(skill.scopeLabel, '项目 ORDERS')
    assert.equal(skill.status, '已启用')
    assert.match(skill.detail ?? '', /custom-alpha/)
    assert.ok(!alpha.body.includes('SECRET-SKILL-BODY-SHOULD-NOT-LEAK'))
    assert.ok(!alpha.body.includes('sk-skill-metadata-secret-123456'))

    const byKey = await search(app, '?q=CUSTOM-ALPHA')
    assert.ok(group(byKey.data, 'skills').some((item) => item.id === 'SK-CUSTOM'))

    const disabled = await search(app, '?q=DISABLED%20BETA')
    const off = group(disabled.data, 'skills').find((item) => item.id === 'SK-OFF')
    assert.ok(off)
    assert.equal(off.enabled, false)
    assert.equal(off.status, '已停用')
    assert.equal(off.scope, 'target')
    assert.equal(off.scopeLabel, '指定目标')

    const body = await search(app, '?q=SECRET-SKILL-BODY')
    assert.equal(group(body.data, 'skills').length, 0)
    assert.ok(!body.body.includes('SECRET-SKILL-BODY'))
  })

  await t.test('automations expose schedule and pause state without instructions', async () => {
    const weekly = await search(app, `?q=${encodeURIComponent('发布提醒')}`)
    const automation = group(weekly.data, 'automations').find((item) => item.id === 'AUTO-WEEKLY')
    assert.ok(automation)
    assert.equal(automation.enabled, true)
    assert.equal(automation.schedule, 'weekly')
    assert.equal(automation.scheduleLabel, '每周一 09:30')
    assert.equal(automation.status, '已启用')
    assert.ok(!weekly.body.includes('SECRET-AUTOMATION-INSTRUCTION'))

    const bySchedule = await search(app, `?q=${encodeURIComponent('每周')}`)
    assert.ok(group(bySchedule.data, 'automations').some((item) => item.id === 'AUTO-WEEKLY'))

    const paused = await search(app, '?q=PAUSED%20AUDIT')
    const pausedItem = group(paused.data, 'automations').find((item) => item.id === 'AUTO-PAUSED')
    assert.ok(pausedItem)
    assert.equal(pausedItem.enabled, false)
    assert.equal(pausedItem.status, '已暂停')

    const instruction = await search(app, '?q=SECRET-AUTOMATION-INSTRUCTION')
    assert.equal(group(instruction.data, 'automations').length, 0)
    assert.ok(!instruction.body.includes('SECRET-AUTOMATION-INSTRUCTION'))
  })

  await t.test('workflow definitions and recent runs are searchable with safe fields', async () => {
    const release = await search(app, '?q=release%20pipeline')
    const definitions = group(release.data, 'workflows')
    assert.ok(definitions.some((item) => item.id === 'WF-RELEASE' && item.stepCount === 2))
    assert.ok(
      group(release.data, 'workflowRuns').some((item) => item.id === 'RUN-RELEASE-1'),
      'run should match through its workflow definition name',
    )
    const run = group(release.data, 'workflowRuns').find((item) => item.id === 'RUN-RELEASE-1')
    assert.ok(run)
    assert.equal(run.workflowId, 'WF-RELEASE')
    assert.equal(run.status, '已完成')
    assert.equal(run.typeLabel, '编排运行')

    const nightly = await search(app, '?q=NIGHTLY')
    assert.ok(group(nightly.data, 'workflows').some((item) => item.id === 'WF-NIGHTLY'))
    assert.ok(group(nightly.data, 'workflowRuns').some((item) => item.id === 'RUN-NIGHTLY-2'))

    const ready = await search(app, `?q=${encodeURIComponent('就绪')}`)
    assert.ok(group(ready.data, 'workflows').some((item) => item.id === 'WF-RELEASE'))
    const running = await search(app, '?q=running')
    assert.ok(group(running.data, 'workflows').some((item) => item.id === 'WF-NIGHTLY'))
    assert.ok(group(running.data, 'workflowRuns').some((item) => item.id === 'RUN-NIGHTLY-2'))

    const byRunId = await search(app, '?q=RUN-ORPHAN-3')
    const orphan = group(byRunId.data, 'workflowRuns').find((item) => item.id === 'RUN-ORPHAN-3')
    assert.ok(orphan)
    assert.equal(orphan.status, '失败')

    for (const secret of [
      'SECRET-WORKFLOW-GOAL',
      'SECRET-RUN-GOAL',
      'SECRET-RUN-SUMMARY',
      'SECRET-RUN-ERROR',
      'SECRET-NIGHTLY-GOAL',
    ]) {
      const response = await search(app, `?q=${secret}`)
      assert.equal(group(response.data, 'workflows').length, 0, secret)
      assert.equal(group(response.data, 'workflowRuns').length, 0, secret)
      assert.ok(!response.body.includes(secret))
    }
  })

  await t.test('spaces include active and archived states', async () => {
    const alpha = await search(app, '?q=ALPHA%20SPACE')
    const space = group(alpha.data, 'spaces').find((item) => item.id === 'SPC-ALPHA')
    assert.ok(space)
    assert.equal(space.status, '可用')
    assert.equal(space.typeLabel, '空间')

    const legacy = await search(app, '?q=LEGACY%20ARCHIVE')
    const archived = group(legacy.data, 'spaces').find((item) => item.id === 'SPC-OLDLINK')
    assert.ok(archived)
    assert.equal(archived.status, '已归档')
  })

  await t.test('limit applies per group, defaults to 5, ranks exact matches first and is stable', async () => {
    const defaults = await search(app, '?q=limit%20project')
    const projects = group(defaults.data, 'projects')
    assert.equal(projects.length, SEARCH_DEFAULT_LIMIT)
    assert.equal(projects[0]?.name, 'limit project')
    assert.equal(defaults.data.limit, 5)

    const limited = await search(app, '?q=limit%20project&limit=3')
    assert.equal(group(limited.data, 'projects').length, 3)

    const first = await search(app, '?q=limit%20project&limit=4')
    const second = await search(app, '?q=limit%20project&limit=4')
    assert.deepEqual(first.data.groups, second.data.groups)
    assert.deepEqual(
      group(first.data, 'projects').map((item) => item.id),
      ['PRJ-LIMIT-00', 'PRJ-LIMIT-11', 'PRJ-LIMIT-10', 'PRJ-LIMIT-09'],
    )
  })

  await t.test('never leaks secrets, credentials, private paths or private text', async () => {
    const normal = await search(app, `?q=${encodeURIComponent('检查')}`)
    const secretConversation = group(normal.data, 'conversations').find((item) => item.id === 'CNV-SECRET')
    assert.ok(secretConversation)
    assert.match(secretConversation.name, /已脱敏/)
    assert.match(secretConversation.detail, /已脱敏/)
    assert.match(secretConversation.summary ?? '', /已脱敏/)
    assert.ok(!normal.body.includes('sk-live-abcdef123456'))
    assert.ok(!normal.body.includes('supersecretvalue12345'))

    const targeted = await search(app, '?q=sk-live-abcdef123456')
    assert.equal(targeted.statusCode, 200)
    assert.equal(targeted.data.total, 0)
    assert.ok(!targeted.body.includes('sk-live-abcdef123456'))

    const headers = await search(app, '?q=AUTHORIZATION')
    assert.equal(headers.statusCode, 200)
    assert.ok(!headers.body.includes('supersecretvalue12345'))
    assert.ok(!headers.body.includes('Bearer supersecretvalue12345'))

    const all = await search(app, '?q=project&limit=20')
    assert.ok(!all.body.includes('C:\\secret-root'))

    for (const leaked of [
      'SECRET-TARGET-INSTRUCTIONS',
      'sk-target-config-secret-123456',
      'SECRET-PROFILE-INSTRUCTIONS',
      'SECRET-SKILL-BODY-SHOULD-NOT-LEAK',
      'sk-skill-metadata-secret-123456',
      'SECRET-AUTOMATION-INSTRUCTION',
      'SECRET-WORKFLOW-GOAL',
      'SECRET-RUN-SUMMARY',
      'sk-provider-credential-should-never-leak',
      'sk-model-credential-should-never-leak',
    ]) {
      const response = await search(app, `?q=${encodeURIComponent(leaked)}`)
      assert.equal(response.data.total, 0, leaked)
      assert.ok(!response.body.includes(leaked), leaked)
    }
  })

  await t.test('endpoint is read-only even when SQLite forbids writes', async () => {
    fixture.db.exec('PRAGMA query_only = ON')
    try {
      const response = await search(app, `?q=${encodeURIComponent('支付')}`)
      assert.equal(response.statusCode, 200)
      assert.ok(response.data.total > 0)
    } finally {
      fixture.db.exec('PRAGMA query_only = OFF')
    }
  })
})

test('redactSearchText removes common credential patterns', () => {
  assert.equal(redactSearchText('sk-proj-abcdef1234567890'), '[已脱敏]')
  assert.equal(redactSearchText('Authorization: Bearer abc.def.ghi123456'), 'Authorization: Bearer [已脱敏]')
  assert.equal(redactSearchText('api_key=super-secret-value'), 'api_key=[已脱敏]')
  assert.equal(redactSearchText('https://user:pass@example.test/v1'), 'https://[已脱敏]@example.test/v1')
  assert.equal(redactSearchText('正常标题 100% 可用'), '正常标题 100% 可用')
  assert.equal(redactSearchText('x'.repeat(200), 20).length, 20)
})
