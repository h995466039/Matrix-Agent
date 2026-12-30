import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import test from 'node:test'
import { createTempGitRepo, createTestApp, makeTempDir } from './helper.js'

function sha256File(filePath: string): string {
  return createHash('sha256').update(fs.readFileSync(filePath)).digest('hex')
}

test('Orca import migrates data plugins and historical sessions safely with redaction and dedupe', async (context) => {
  const root = makeTempDir('relay-orca-plugin-session-')
  const appDataDir = path.join(root, 'AppData', 'Roaming')
  const homeDir = path.join(root, 'home')
  fs.mkdirSync(path.join(appDataDir, 'orca', 'plugins'), { recursive: true })
  fs.mkdirSync(homeDir, { recursive: true })
  const repoDir = createTempGitRepo(root, 'session-repo')

  // Data-only plugin with theme/command contributions and two MCP presets.
  const dataPluginDir = path.join(appDataDir, 'orca', 'plugins', 'stablyai.orca-demo-tools')
  const dataPluginHash = path.join(dataPluginDir, 'abcdef0123456789abcdef0123456789')
  fs.mkdirSync(dataPluginHash, { recursive: true })
  fs.writeFileSync(path.join(dataPluginDir, 'current'), 'abcdef0123456789abcdef0123456789\n', 'utf8')
  const dataPluginManifest = {
    manifestVersion: 2,
    id: 'orca-demo-tools',
    publisher: 'stablyai',
    name: 'Demo Tools',
    version: '2.1.0',
    execution: 'data',
    description: 'Data-only demo plugin',
    contributes: {
      themes: [{ id: 'demo-dark', title: 'Demo Dark', path: 'themes/dark.json' }],
      commands: [{ id: 'demo.run', title: 'Run Demo' }],
      mcpServers: [
        { name: 'demo_http', url: 'https://mcp.example.test/mcp' },
        {
          name: 'demo_stdio',
          command: 'npx',
          args: ['-y', '@demo/mcp'],
          env: { DEMO_TOKEN: 'plugin-env-secret-should-not-copy' },
        },
      ],
    },
    capabilities: [],
  }
  fs.writeFileSync(
    path.join(dataPluginHash, 'orca-plugin.json'),
    JSON.stringify(dataPluginManifest, null, 2),
    'utf8',
  )

  // Code-bearing plugin must be rejected rather than executed or imported as runnable.
  const codePluginDir = path.join(appDataDir, 'orca', 'plugins', 'acme.orca-code-plugin')
  const codePluginHash = path.join(codePluginDir, '11112222333344445555666677778888')
  fs.mkdirSync(codePluginHash, { recursive: true })
  fs.writeFileSync(path.join(codePluginDir, 'current'), '11112222333344445555666677778888', 'utf8')
  fs.writeFileSync(
    path.join(codePluginHash, 'orca-plugin.json'),
    JSON.stringify({
      manifestVersion: 2,
      id: 'orca-code-plugin',
      publisher: 'acme',
      name: 'Code Plugin',
      version: '1.0.0',
      execution: 'worker',
      main: 'dist/main.js',
      contributes: { commands: [{ id: 'code.run', title: 'Run Code' }] },
      capabilities: [],
    }),
    'utf8',
  )

  // Historical Orca session database (read-only source).
  const sessionDbPath = path.join(appDataDir, 'orca', 'agent-session-domain.db')
  const sessionDb = new DatabaseSync(sessionDbPath)
  sessionDb.exec(`
    CREATE TABLE agent_session_records (session_id TEXT PRIMARY KEY, record_json TEXT NOT NULL);
    CREATE TABLE journal_items (
      session_id TEXT NOT NULL,
      sequence INTEGER NOT NULL,
      kind TEXT NOT NULL,
      message_role TEXT,
      hidden INTEGER DEFAULT 0,
      payload_json TEXT NOT NULL
    );
  `)
  const insertRecord = sessionDb.prepare(
    'INSERT INTO agent_session_records(session_id, record_json) VALUES (?, ?)',
  )
  const insertItem = sessionDb.prepare(
    `INSERT INTO journal_items(session_id, sequence, kind, message_role, hidden, payload_json)
     VALUES (?, ?, ?, ?, ?, ?)`,
  )
  const nowMs = Date.now()
  insertRecord.run(
    'session-secret-1',
    JSON.stringify({
      schemaVersion: 2,
      conversationName: '调试导入会话',
      provider: 'codex',
      createdAt: nowMs - 60_000,
      updatedAt: nowMs,
      location: { workspaceId: `ws-uuid::${repoDir}` },
    }),
  )
  const secretValue = 'verysecretvalue999'
  const passwordValue = 'verysecretpass1'
  const messageBody = (role: 'user' | 'assistant', text: string) =>
    JSON.stringify({
      itemId: `item-${Math.random()}`,
      revision: 1,
      body: { kind: 'message', role, blocks: [{ type: 'text', text }] },
    })
  insertItem.run(
    'session-secret-1',
    1,
    'message',
    'user',
    0,
    messageBody(
      'user',
      `请检查配置 api_${'key'}=${secretValue} password: ${passwordValue}`,
    ),
  )
  insertItem.run(
    'session-secret-1',
    2,
    'message',
    'assistant',
    0,
    messageBody('assistant', '收到，我先读取配置再回答。'),
  )
  insertItem.run(
    'session-secret-1',
    3,
    'message',
    'reasoning',
    0,
    messageBody('assistant', '这段推理不应被导入'),
  )
  insertItem.run(
    'session-secret-1',
    4,
    'tool-call',
    'tool',
    0,
    JSON.stringify({ body: { kind: 'tool', role: 'tool' } }),
  )
  insertItem.run(
    'session-empty-2',
    1,
    'status',
    'system',
    0,
    JSON.stringify({ body: { kind: 'status' } }),
  )
  insertRecord.run(
    'session-empty-2',
    JSON.stringify({
      conversationName: 'Empty Session',
      provider: 'opencode2',
      updatedAt: nowMs - 120_000,
      location: { workspaceId: 'folder:abc' },
    }),
  )
  sessionDb.close()
  const sessionDbBefore = sha256File(sessionDbPath)

  const instance = await createTestApp(root, {
    orcaAppDataDir: appDataDir,
    orcaHomeDir: homeDir,
  })
  context.after(instance.close)
  const { app, services } = instance
  const dataOf = (response: { statusCode: number; body: string; json: () => any }): any => {
    assert.ok(response.statusCode < 400, response.body)
    const body = response.json()
    assert.equal(body.ok, true, response.body)
    return body.data
  }
  const post = async (url: string, payload: unknown, idemKey: string) =>
    app.inject({
      method: 'POST',
      url,
      headers: { 'idempotency-key': idemKey },
      payload: payload as Record<string, unknown>,
    })

  // Register the local project so imported sessions can be auto-linked by path.
  const projectResponse = await post(
    '/api/v1/projects',
    { code: 'SESSION', name: 'Session Repo', path: repoDir, allowedHarnesses: ['PI', 'DSH'] },
    'session-project-1',
  )
  assert.equal(projectResponse.statusCode, 201, projectResponse.body)
  const projectId = projectResponse.json().data.project.id as string

  const detectedResponse = await app.inject({ method: 'GET', url: '/api/v1/studio/import/orca' })
  const detected = dataOf(detectedResponse)
  assert.ok(!detectedResponse.body.includes('plugin-env-secret-should-not-copy'))
  assert.equal(detected.detected, true)
  assert.equal(detected.plugins.length, 2)
  const dataPlugin = detected.plugins.find((item: any) => item.name === 'Demo Tools')
  const codePlugin = detected.plugins.find((item: any) => item.name === 'Code Plugin')
  assert.ok(dataPlugin && codePlugin)
  assert.equal(dataPlugin.eligible, true)
  assert.equal(dataPlugin.hasCode, false)
  assert.equal(dataPlugin.version, '2.1.0')
  assert.equal(dataPlugin.mcpServers.length, 2)
  const stdioPreset = dataPlugin.mcpServers.find((item: any) => item.name === 'demo_stdio')
  assert.equal(stdioPreset.transport, 'stdio')
  assert.equal(stdioPreset.command, 'npx')
  assert.deepEqual(stdioPreset.envKeys, ['DEMO_TOKEN'])
  assert.equal(Object.hasOwn(stdioPreset, 'env'), false)
  assert.ok(
    dataPlugin.contributions.some((item: any) => item.kind === 'themes' && item.name === 'Demo Dark'),
  )
  assert.ok(
    dataPlugin.contributions.some((item: any) => item.kind === 'mcpServers' && item.name === 'demo_stdio'),
  )
  assert.equal(codePlugin.eligible, false)
  assert.equal(codePlugin.hasCode, true)
  assert.match(String(codePlugin.reason), /可执行代码/)

  assert.equal(detected.sessions.length, 2)
  const session = detected.sessions.find((item: any) => item.sessionId === 'session-secret-1')
  const emptySession = detected.sessions.find((item: any) => item.sessionId === 'session-empty-2')
  assert.ok(session && emptySession)
  assert.equal(session.title, '调试导入会话')
  assert.equal(session.provider, 'codex')
  assert.equal(session.messageCount, 2)
  assert.equal(session.importableMessageCount, 2)
  assert.equal(session.eligible, true)
  assert.equal(session.workspacePath, repoDir)
  assert.equal(emptySession.eligible, false)
  assert.equal(emptySession.workspacePath, null)
  assert.match(String(emptySession.reason), /没有可导入/)

  const imported = dataOf(
    await post(
      '/api/v1/studio/import/orca',
      {
        plugins: [{ id: dataPlugin.id }, { id: codePlugin.id }],
        sessions: [{ id: session.id }],
      },
      'orca-plugin-session-import-1',
    ),
  )
  const pluginResult = imported.results.find((item: any) => item.kind === 'plugin' && item.name === 'Demo Tools')
  const codeResult = imported.results.find((item: any) => item.kind === 'plugin' && item.name === 'Code Plugin')
  const sessionResult = imported.results.find((item: any) => item.kind === 'session')
  assert.ok(pluginResult && codeResult && sessionResult)
  assert.equal(pluginResult.status, 'imported')
  assert.ok(pluginResult.pluginId)
  assert.match(String(pluginResult.message), /默认停用/)
  assert.match(String(pluginResult.message), /2 个未启用的 MCP 服务器/)
  assert.equal(codeResult.status, 'failed')
  assert.match(String(codeResult.message), /可执行代码/)
  assert.equal(sessionResult.status, 'imported')
  assert.ok(sessionResult.conversationId)
  assert.match(String(sessionResult.message), /2\/2 条文本消息/)
  assert.match(String(sessionResult.message), /已脱敏 1 条/)

  // Imported plugin is stored as a disabled data-reference record with no leaked env values.
  const pluginRow = services.db
    .prepare('SELECT * FROM studio_plugins WHERE id = ?')
    .get(pluginResult.pluginId) as any
  assert.ok(pluginRow)
  assert.equal(Number(pluginRow.enabled), 0)
  assert.equal(pluginRow.plugin_key, dataPlugin.pluginKey)
  assert.ok(!String(pluginRow.manifest_json).includes('plugin-env-secret-should-not-copy'))
  const manifest = JSON.parse(pluginRow.manifest_json)
  assert.equal(manifest.source, 'orca')
  assert.equal(manifest.external.kind, 'orca')
  assert.equal(manifest.external.pluginId, 'stablyai.orca-demo-tools')
  assert.equal(manifest.external.execution, 'data')
  assert.equal(manifest.contributions.some((item: any) => item.kind === 'themes'), true)
  const installedResponse = await app.inject({
    method: 'GET',
    url: '/api/v1/studio/plugins/installed',
  })
  const installedItem = dataOf(installedResponse).items.find((item: any) => item.id === pluginResult.pluginId)
  assert.equal(installedItem.source, 'orca')
  assert.equal(installedItem.enabled, false)
  assert.equal(installedItem.mcpPresetCount, 0)
  assert.equal(installedItem.resources.length, 2)
  assert.equal(installedItem.resources.every((item: any) => item.type === 'mcp_server' && !item.enabled), true)

  const importedMcp = services.db
    .prepare('SELECT * FROM studio_mcp_servers WHERE id IN (SELECT resource_id FROM studio_plugin_resources WHERE plugin_id = ?) ORDER BY name')
    .all(pluginResult.pluginId) as any[]
  assert.equal(importedMcp.length, 2)
  assert.equal(importedMcp.every((row) => Number(row.enabled) === 0 && row.credential_ref === null), true)
  const httpRow = importedMcp.find((row) => row.name === 'demo_http')
  const stdioRow = importedMcp.find((row) => row.name === 'demo_stdio')
  assert.equal(httpRow.transport, 'http')
  assert.equal(httpRow.url, 'https://mcp.example.test/mcp')
  assert.equal(stdioRow.transport, 'stdio')
  assert.equal(stdioRow.command, 'npx')
  assert.deepEqual(JSON.parse(stdioRow.args_json), ['-y', '@demo/mcp'])
  assert.ok(!String(stdioRow.args_json).includes('plugin-env-secret-should-not-copy'))

  // Imported conversation contains the redacted chronological text messages only.
  const conversationId = sessionResult.conversationId as string
  const conversation = services.db
    .prepare('SELECT * FROM work_conversations WHERE id = ?')
    .get(conversationId) as any
  assert.ok(conversation)
  assert.equal(conversation.title, '调试导入会话')
  assert.ok(services.db.prepare('SELECT 1 AS ok FROM studio_conversations WHERE cid = ?').get(conversationId))
  const member = services.db
    .prepare('SELECT project_id FROM work_conversation_members WHERE work_conversation_id = ?')
    .get(conversationId) as { project_id: string } | undefined
  assert.equal(member?.project_id, projectId)
  const items = (
    services.db
      .prepare('SELECT * FROM work_conversation_items WHERE work_conversation_id = ? ORDER BY seq ASC')
      .all(conversationId) as any[]
  ).filter((item) => item.kind === 'message')
  assert.equal(items.length, 2)
  assert.equal(items[0].kind, 'message')
  assert.equal(items[0].source_type, 'studio_user')
  assert.equal(items[0].author_ref, 'user:local')
  assert.match(String(items[0].body), /\[REDACTED_SECRET\]/)
  assert.ok(!String(items[0].body).includes(secretValue))
  assert.ok(!String(items[0].body).includes(passwordValue))
  assert.equal(items[1].source_type, 'orca_import_assistant')
  assert.equal(items[1].body, '收到，我先读取配置再回答。')
  const payload = JSON.parse(items[0].payload_json)
  assert.equal(payload.importedFrom, 'orca')
  assert.equal(payload.orcaSessionId, 'session-secret-1')
  assert.equal(payload.redacted, true)
  const mapping = services.db
    .prepare('SELECT * FROM studio_orca_import_sessions WHERE source_key = ?')
    .get(session.sourceKey) as any
  assert.equal(mapping.conversation_id, conversationId)
  assert.equal(Number(mapping.message_count), 2)
  assert.equal(Number(mapping.redacted_count), 1)

  // The source Orca database was only read, never modified.
  assert.equal(sha256File(sessionDbPath), sessionDbBefore)

  // Re-scan reports existing items, and re-import skips without duplicates.
  const rescanned = dataOf(
    await app.inject({ method: 'GET', url: '/api/v1/studio/import/orca' }),
  )
  const rescanPlugin = rescanned.plugins.find((item: any) => item.id === dataPlugin.id)
  const rescanSession = rescanned.sessions.find((item: any) => item.id === session.id)
  assert.equal(rescanPlugin.eligible, false)
  assert.equal(rescanPlugin.existingPluginId, pluginResult.pluginId)
  assert.match(String(rescanPlugin.reason), /已存在相同插件/)
  assert.equal(rescanSession.eligible, false)
  assert.equal(rescanSession.existingConversationId, conversationId)
  assert.match(String(rescanSession.reason), /已导入/)

  const beforeConversationCount = Number(
    (services.db.prepare('SELECT COUNT(*) AS n FROM work_conversations').get() as { n: number }).n,
  )
  const reimported = dataOf(
    await post(
      '/api/v1/studio/import/orca',
      { plugins: [{ id: dataPlugin.id }], sessions: [{ id: session.id }] },
      'orca-plugin-session-import-2',
    ),
  )
  const skippedPlugin = reimported.results.find((item: any) => item.kind === 'plugin')
  const skippedSession = reimported.results.find((item: any) => item.kind === 'session')
  assert.equal(skippedPlugin.status, 'skipped')
  assert.equal(skippedPlugin.pluginId, pluginResult.pluginId)
  assert.equal(skippedSession.status, 'skipped')
  assert.equal(skippedSession.conversationId, conversationId)
  const afterConversationCount = Number(
    (services.db.prepare('SELECT COUNT(*) AS n FROM work_conversations').get() as { n: number }).n,
  )
  assert.equal(afterConversationCount, beforeConversationCount)
})
