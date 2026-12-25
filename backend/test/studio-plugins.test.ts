import assert from 'node:assert/strict'
import test from 'node:test'
import { deriveAgentToken } from '../src/auth.js'
import { createTestApp, makeTempDir } from './helper.js'

type TestInstance = Awaited<ReturnType<typeof createTestApp>>
type TestApp = TestInstance['app']
type InjectMethod = 'GET' | 'POST' | 'PATCH' | 'DELETE'

const API = '/api/v1'

function idKey(prefix: string): string {
  return `${prefix}-${Math.random().toString(36).slice(2)}`
}

async function setup(prefix: string, overrides: Record<string, unknown> = {}) {
  const root = makeTempDir(prefix)
  const instance = await createTestApp(root, overrides)
  return { root, instance, app: instance.app, db: instance.services.db }
}

async function inject(
  app: TestApp,
  method: InjectMethod,
  url: string,
  payload?: unknown,
  opts: { key?: string; headers?: Record<string, string> } = {},
) {
  const headers: Record<string, string> = { ...(opts.headers ?? {}) }
  if (opts.key !== undefined) headers['idempotency-key'] = opts.key
  const options: Record<string, unknown> = { method, url, headers }
  if (payload !== undefined) options.payload = payload
  return app.inject(options as Parameters<TestApp['inject']>[0])
}

function install(
  app: TestApp,
  pluginKey: string,
  key = idKey('install'),
  headers?: Record<string, string>,
) {
  return inject(app, 'POST', `${API}/studio/plugins/install`, { pluginKey }, { key, headers })
}

function patchPlugin(
  app: TestApp,
  pluginId: string,
  body: unknown,
  key = idKey('patch-plugin'),
  headers?: Record<string, string>,
) {
  return inject(app, 'PATCH', `${API}/studio/plugins/${encodeURIComponent(pluginId)}`, body, {
    key,
    headers,
  })
}

function deletePlugin(
  app: TestApp,
  pluginId: string,
  expectedVersion?: number,
  key = idKey('delete-plugin'),
  headers?: Record<string, string>,
) {
  const query = expectedVersion !== undefined ? `?expectedVersion=${expectedVersion}` : ''
  return inject(app, 'DELETE', `${API}/studio/plugins/${encodeURIComponent(pluginId)}${query}`, undefined, {
    key,
    headers,
  })
}

async function createUserSkill(app: TestApp, key: string, body = '# User skill\n\nKeep me untouched.') {
  const response = await inject(
    app,
    'POST',
    `${API}/studio/skills`,
    {
      key,
      name: `User ${key}`,
      description: 'User-created skill that plugins must never own or delete',
      body,
    },
    { key: idKey('create-skill') },
  )
  assert.equal(response.statusCode, 201, response.body)
  return response.json().data.item as { id: string; key: string; version: number }
}

async function createUserMcp(app: TestApp, name = 'User Docs MCP') {
  const response = await inject(
    app,
    'POST',
    `${API}/studio/mcp-servers`,
    {
      name,
      transport: 'http',
      url: 'https://mcp.user.example/docs',
      enabled: true,
    },
    { key: idKey('create-mcp') },
  )
  assert.equal(response.statusCode, 201, response.body)
  return response.json().data.item as { id: string; name: string; version: number }
}

function readSkill(db: TestInstance['services']['db'], id: string) {
  return db.prepare('SELECT * FROM studio_skills WHERE id = ?').get(id) as any
}

function readMcp(db: TestInstance['services']['db'], id: string) {
  return db.prepare('SELECT * FROM studio_mcp_servers WHERE id = ?').get(id) as any
}

/* -------------------------------------------------------------------------- */

test('Studio plugins: catalog is deterministic, declarative and merges nothing before install', async (context) => {
  const { instance, app } = await setup('relay-studio-plugins-catalog-')
  context.after(instance.close)

  const first = await inject(app, 'GET', `${API}/studio/plugins/catalog`)
  assert.equal(first.statusCode, 200, first.body)
  const catalog = first.json().data
  assert.equal(catalog.mode, 'declarative-local')
  assert.equal(catalog.total, 6)
  assert.equal(catalog.installedCount, 0)
  assert.deepEqual(
    catalog.categories.map((entry: any) => entry.id),
    ['all', 'development', 'quality', 'release', 'docs'],
  )
  assert.deepEqual(
    catalog.items.map((item: any) => item.pluginKey),
    [
      'code-review-suite',
      'api-contract-kit',
      'test-craft-kit',
      'release-toolkit',
      'incident-response-kit',
      'docs-studio-pack',
    ],
  )

  const reservedBuiltinKeys = new Set(['plan', 'review', 'test', 'trace'])
  const seenSkillKeys = new Set<string>()
  let mcpPresetPlugins = 0
  for (const item of catalog.items) {
    assert.equal(item.installed, false)
    assert.equal(item.enabled, null)
    assert.equal(item.installedState, null)
    assert.equal(item.version, '1.0.0')
    assert.ok(item.name.length > 0 && item.description.length > 0)
    assert.ok(item.categoryLabel.length > 0)
    assert.ok(Array.isArray(item.tags) && item.tags.length > 0)
    assert.ok(item.permissions.includes('skills:install'))
    assert.equal(item.skillCount, item.capabilities.skills.length)
    assert.ok(item.skillCount >= 1, `${item.pluginKey} ships at least one skill`)
    assert.equal(item.mcpPresetCount, item.capabilities.mcpPresets.length)
    for (const skill of item.capabilities.skills) {
      assert.match(skill.key, /^[a-z][a-z0-9-]{0,47}$/)
      assert.ok(!reservedBuiltinKeys.has(skill.key), `${skill.key} is not a reserved builtin key`)
      assert.ok(!seenSkillKeys.has(skill.key), `${skill.key} is unique across the catalog`)
      seenSkillKeys.add(skill.key)
      assert.ok(skill.name.length > 0 && skill.description.length > 0)
      assert.equal('body' in skill, false, 'catalog only exposes skill summaries')
    }
    if (item.mcpPresetCount > 0) {
      mcpPresetPlugins += 1
      assert.ok(item.permissions.includes('mcp:preset'))
      for (const preset of item.capabilities.mcpPresets) {
        assert.equal(preset.transport, 'http')
        assert.equal(preset.requiresSetup, true)
        assert.match(preset.url, /^https:\/\/mcp\.example\.invalid\//)
        assert.match(preset.description, /停用/)
      }
    }
  }
  assert.equal(mcpPresetPlugins, 2)
  assert.equal(seenSkillKeys.size, 11)

  const second = await inject(app, 'GET', `${API}/studio/plugins/catalog`)
  assert.equal(second.statusCode, 200, second.body)
  assert.deepEqual(second.json().data, catalog, 'catalog output is deterministic')

  const installed = await inject(app, 'GET', `${API}/studio/plugins/installed`)
  assert.equal(installed.statusCode, 200, installed.body)
  assert.deepEqual(installed.json().data.items, [])
})

test('Studio plugins: install creates owned skill and disabled MCP preset rows with idempotent replay', async (context) => {
  const { instance, app, db } = await setup('relay-studio-plugins-install-')
  context.after(instance.close)

  // Seed a user-created MCP server so we can prove install never touches it.
  const userMcp = await createUserMcp(app)

  const key = idKey('install')
  const installed = await install(app, 'api-contract-kit', key)
  assert.equal(installed.statusCode, 201, installed.body)
  const data = installed.json().data
  const plugin = data.item
  assert.match(plugin.id, /^PLG-/)
  assert.equal(plugin.pluginKey, 'api-contract-kit')
  assert.equal(plugin.name, 'API 契约工具包')
  assert.equal(plugin.version, '1.0.0')
  assert.equal(plugin.installedVersion, '1.0.0')
  assert.equal(plugin.updateAvailable, false)
  assert.equal(plugin.enabled, true)
  assert.equal(plugin.revision, 1)
  assert.deepEqual(plugin.tags, ['API', 'OpenAPI', '契约'])
  assert.deepEqual(plugin.permissions, ['skills:install', 'mcp:preset'])
  assert.equal(plugin.resources.length, 2)
  const skillResource = plugin.resources.find((entry: any) => entry.type === 'skill')
  const mcpResource = plugin.resources.find((entry: any) => entry.type === 'mcp_server')
  assert.ok(skillResource && mcpResource)
  assert.equal(skillResource.key, 'openapi-review')
  assert.equal(skillResource.status, 'active')
  assert.equal(skillResource.enabled, true)
  assert.equal(mcpResource.key, 'api-docs')
  assert.equal(mcpResource.status, 'disabled')
  assert.equal(mcpResource.enabled, false)

  // Owned rows exist in the shared Studio tables.
  const skillRow = readSkill(db, skillResource.id)
  assert.ok(skillRow, 'skill row exists')
  assert.equal(skillRow.key, 'openapi-review')
  assert.equal(skillRow.name, 'OpenAPI 契约评审')
  assert.equal(skillRow.origin, 'import')
  assert.equal(Number(skillRow.enabled), 1)
  assert.equal(Number(skillRow.version), 1)
  assert.match(skillRow.body, /OpenAPI Contract Review/)
  const metadata = JSON.parse(skillRow.metadata_json)
  assert.equal(metadata.pluginKey, 'api-contract-kit')
  assert.equal(metadata.resourceKey, 'openapi-review')

  const mcpRow = readMcp(db, mcpResource.id)
  assert.ok(mcpRow, 'MCP preset row exists')
  assert.equal(mcpRow.name, 'API 契约工具包 · API 文档 MCP 预设')
  assert.equal(mcpRow.transport, 'http')
  assert.equal(mcpRow.url, 'https://mcp.example.invalid/api-docs')
  assert.equal(mcpRow.credential_ref, null)
  assert.equal(Number(mcpRow.enabled), 0, 'MCP presets are created disabled')
  assert.ok(mcpRow.disabled_at, 'disabled timestamp is recorded')
  assert.equal(Number(mcpRow.version), 1)

  const links = db
    .prepare('SELECT * FROM studio_plugin_resources WHERE plugin_id = ? ORDER BY resource_type')
    .all(plugin.id) as any[]
  assert.equal(links.length, 2)
  assert.deepEqual(links.map((link) => link.resource_type).sort(), ['mcp_server', 'skill'])
  assert.ok(links.every((link) => typeof link.fingerprint === 'string' && link.fingerprint.length === 64))

  // The existing Skills and MCP services see the plugin resources.
  const skillsList = await inject(app, 'GET', `${API}/studio/skills`)
  assert.equal(skillsList.statusCode, 200, skillsList.body)
  const listedSkill = skillsList.json().data.items.find((item: any) => item.id === skillResource.id)
  assert.ok(listedSkill, 'installed skill is listed')
  assert.equal(listedSkill.enabled, true)
  assert.equal(listedSkill.available, true)
  assert.equal(listedSkill.origin, 'import')

  const mcpList = await inject(app, 'GET', `${API}/studio/mcp-servers`)
  assert.equal(mcpList.statusCode, 200, mcpList.body)
  const listedMcp = mcpList.json().data.items.find((item: any) => item.id === mcpResource.id)
  assert.ok(listedMcp, 'MCP preset is listed')
  assert.equal(listedMcp.enabled, false)

  // Idempotent replay returns the exact same 201 envelope without duplicating rows.
  const replay = await install(app, 'api-contract-kit', key)
  assert.equal(replay.statusCode, 201, replay.body)
  assert.deepEqual(replay.json().data, data)
  assert.equal((db.prepare('SELECT COUNT(*) AS n FROM studio_plugins').get() as any).n, 1)
  assert.equal((db.prepare('SELECT COUNT(*) AS n FROM studio_plugin_resources').get() as any).n, 2)
  assert.equal(
    (db.prepare("SELECT COUNT(*) AS n FROM studio_skills WHERE key = 'openapi-review'").get() as any).n,
    1,
  )
  assert.equal(
    (db.prepare("SELECT COUNT(*) AS n FROM studio_mcp_servers WHERE url = 'https://mcp.example.invalid/api-docs'").get() as any).n,
    1,
  )

  // Duplicate install with a fresh key is a 409, not a second copy.
  const duplicate = await install(app, 'api-contract-kit')
  assert.equal(duplicate.statusCode, 409, duplicate.body)
  const duplicateError = duplicate.json().error
  assert.equal(duplicateError.code, 'RESOURCE_IN_USE')
  assert.equal(duplicateError.details.reason, 'already_installed')
  assert.equal(duplicateError.details.installedId, plugin.id)
  assert.equal(duplicateError.details.installedVersion, '1.0.0')
  assert.equal(duplicateError.details.catalogVersion, '1.0.0')

  // Reusing the same Idempotency-Key for a different payload is rejected.
  const reusedKey = await install(app, 'code-review-suite', key)
  assert.equal(reusedKey.statusCode, 409, reusedKey.body)
  assert.equal(reusedKey.json().error.code, 'IDEMPOTENCY_KEY_REUSED')
  assert.equal((db.prepare('SELECT COUNT(*) AS n FROM studio_plugins').get() as any).n, 1)

  // Catalog merges installed state, installed endpoint lists the record, and the
  // user-created MCP server exists once and is completely untouched.
  const catalog = await inject(app, 'GET', `${API}/studio/plugins/catalog`)
  const catalogData = catalog.json().data
  assert.equal(catalogData.installedCount, 1)
  const catalogItem = catalogData.items.find((item: any) => item.pluginKey === 'api-contract-kit')
  assert.equal(catalogItem.installed, true)
  assert.equal(catalogItem.enabled, true)
  assert.deepEqual(catalogItem.installedState, plugin)
  const other = catalogData.items.find((item: any) => item.pluginKey === 'code-review-suite')
  assert.equal(other.installed, false)

  const installedList = await inject(app, 'GET', `${API}/studio/plugins/installed`)
  assert.equal(installedList.statusCode, 200, installedList.body)
  assert.deepEqual(installedList.json().data.items, [plugin])

  const userMcpRow = readMcp(db, userMcp.id)
  assert.equal(userMcpRow.name, 'User Docs MCP')
  assert.equal(Number(userMcpRow.enabled), 1)
  assert.equal(
    (db.prepare('SELECT COUNT(*) AS n FROM studio_mcp_servers').get() as any).n,
    2,
  )
})

test('Studio plugins: enable/disable toggles owned skills, forces MCP presets off, and checks revisions', async (context) => {
  const { instance, app, db } = await setup('relay-studio-plugins-toggle-')
  context.after(instance.close)

  const installed = await install(app, 'incident-response-kit')
  assert.equal(installed.statusCode, 201, installed.body)
  let plugin = installed.json().data.item
  const skillResources = plugin.resources.filter((entry: any) => entry.type === 'skill')
  const mcpResource = plugin.resources.find((entry: any) => entry.type === 'mcp_server')
  assert.equal(skillResources.length, 2)
  assert.ok(mcpResource)
  assert.equal(plugin.revision, 1)

  // Nothing is enabled/connected automatically beyond skills.
  for (const resource of skillResources) {
    const row = readSkill(db, resource.id)
    assert.equal(Number(row.enabled), 1)
    assert.equal(Number(row.version), 1)
  }
  assert.equal(Number(readMcp(db, mcpResource.id).enabled), 0)

  // An operator may complete/enable the preset manually; disabling the plugin
  // must force it back off.
  const manualEnable = await inject(
    app,
    'PATCH',
    `${API}/studio/mcp-servers/${mcpResource.id}`,
    { expectedVersion: 1, enabled: true },
    { key: idKey('mcp-enable') },
  )
  assert.equal(manualEnable.statusCode, 200, manualEnable.body)
  assert.equal(Number(readMcp(db, mcpResource.id).enabled), 1)
  assert.equal(Number(readMcp(db, mcpResource.id).version), 2)

  const stale = await patchPlugin(app, plugin.id, { expectedVersion: 99, enabled: false })
  assert.equal(stale.statusCode, 409, stale.body)
  assert.equal(stale.json().error.code, 'VERSION_CONFLICT')
  assert.equal(stale.json().error.details.currentVersion, 1)

  const disabled = await patchPlugin(app, plugin.id, { expectedVersion: 1, enabled: false })
  assert.equal(disabled.statusCode, 200, disabled.body)
  plugin = disabled.json().data.item
  assert.equal(plugin.enabled, false)
  assert.equal(plugin.revision, 2)
  for (const resource of skillResources) {
    const row = readSkill(db, resource.id)
    assert.equal(Number(row.enabled), 0, 'owned skill disabled with the plugin')
    assert.equal(Number(row.version), 2, 'owned skill revision bumped')
    const listed = plugin.resources.find((entry: any) => entry.id === resource.id)
    assert.equal(listed.status, 'disabled')
    assert.equal(listed.enabled, false)
  }
  const disabledMcp = readMcp(db, mcpResource.id)
  assert.equal(Number(disabledMcp.enabled), 0, 'manually enabled MCP preset is forced off')
  assert.equal(Number(disabledMcp.version), 3)
  assert.ok(disabledMcp.disabled_at)

  // Stale revision after the toggle is rejected.
  const staleAgain = await patchPlugin(app, plugin.id, { expectedVersion: 1, enabled: true })
  assert.equal(staleAgain.statusCode, 409, staleAgain.body)

  const enabled = await patchPlugin(app, plugin.id, { expectedVersion: 2, enabled: true })
  assert.equal(enabled.statusCode, 200, enabled.body)
  plugin = enabled.json().data.item
  assert.equal(plugin.enabled, true)
  assert.equal(plugin.revision, 3)
  for (const resource of skillResources) {
    const row = readSkill(db, resource.id)
    assert.equal(Number(row.enabled), 1, 'owned skill re-enabled with the plugin')
    assert.equal(Number(row.version), 3)
    const listed = plugin.resources.find((entry: any) => entry.id === resource.id)
    assert.equal(listed.status, 'active')
  }
  const stillDisabledMcp = readMcp(db, mcpResource.id)
  assert.equal(Number(stillDisabledMcp.enabled), 0, 're-enabling a plugin never auto-enables MCP presets')
  assert.equal(Number(stillDisabledMcp.version), 3)

  // Validation and lookup errors.
  const missingVersion = await patchPlugin(app, plugin.id, { enabled: false })
  assert.equal(missingVersion.statusCode, 400, missingVersion.body)
  assert.equal(missingVersion.json().error.details.field, 'expectedVersion')
  const badEnabled = await patchPlugin(app, plugin.id, { expectedVersion: 3, enabled: 'yes' })
  assert.equal(badEnabled.statusCode, 400, badEnabled.body)
  assert.equal(badEnabled.json().error.details.field, 'enabled')
  const extraField = await patchPlugin(app, plugin.id, { expectedVersion: 3, enabled: false, manifest: {} })
  assert.equal(extraField.statusCode, 400, extraField.body)
  const missingPlugin = await patchPlugin(app, 'PLG-missing', { expectedVersion: 1, enabled: true })
  assert.equal(missingPlugin.statusCode, 404, missingPlugin.body)
  const noIdempotency = await inject(app, 'PATCH', `${API}/studio/plugins/${plugin.id}`, {
    expectedVersion: 3,
    enabled: false,
  })
  assert.equal(noIdempotency.statusCode, 400, noIdempotency.body)
  assert.equal(Number(readPluginRevision(db, plugin.id)), 3, 'rejected writes do not bump the revision')
})

function readPluginRevision(db: TestInstance['services']['db'], pluginId: string): number {
  return Number((db.prepare('SELECT revision FROM studio_plugins WHERE id = ?').get(pluginId) as any).revision)
}

test('Studio plugins: uninstall removes only untouched owned resources and preserves user content', async (context) => {
  const { instance, app, db } = await setup('relay-studio-plugins-uninstall-')
  context.after(instance.close)

  const userSkill = await createUserSkill(app, 'user-notes')
  const userMcp = await createUserMcp(app)

  /* ---- skills-only plugin with one edited owned skill ---- */
  const first = await install(app, 'code-review-suite')
  assert.equal(first.statusCode, 201, first.body)
  let plugin = first.json().data.item
  const diffResource = plugin.resources.find((entry: any) => entry.key === 'diff-review')
  const securityResource = plugin.resources.find((entry: any) => entry.key === 'security-audit')
  assert.ok(diffResource && securityResource)

  const edited = await inject(
    app,
    'PATCH',
    `${API}/studio/skills/${securityResource.id}`,
    {
      expectedVersion: 1,
      name: '我的安全审查',
      body: '# Customized\n\nUser edited these instructions.',
    },
    { key: idKey('edit-skill') },
  )
  assert.equal(edited.statusCode, 200, edited.body)

  // Ownership status is visible before uninstall.
  const listed = await inject(app, 'GET', `${API}/studio/plugins/installed`)
  const beforeUninstall = listed.json().data.items.find((item: any) => item.id === plugin.id)
  assert.equal(beforeUninstall.resources.find((entry: any) => entry.id === securityResource.id).status, 'modified')
  assert.equal(beforeUninstall.resources.find((entry: any) => entry.id === diffResource.id).status, 'active')

  const wrongRevision = await deletePlugin(app, plugin.id, 2)
  assert.equal(wrongRevision.statusCode, 409, wrongRevision.body)
  assert.equal(wrongRevision.json().error.code, 'VERSION_CONFLICT')
  assert.ok(db.prepare('SELECT 1 FROM studio_plugins WHERE id = ?').get(plugin.id))

  const removedFirst = await deletePlugin(app, plugin.id, 1)
  assert.equal(removedFirst.statusCode, 200, removedFirst.body)
  const result = removedFirst.json().data
  assert.equal(result.removed, true)
  assert.equal(result.pluginId, plugin.id)
  assert.equal(result.pluginKey, 'code-review-suite')
  assert.deepEqual(
    result.removedResources.map((entry: any) => `${entry.type}:${entry.key}`),
    ['skill:diff-review'],
  )
  assert.deepEqual(
    result.preservedResources.map((entry: any) => `${entry.type}:${entry.key}:${entry.reason}`),
    ['skill:security-audit:modified'],
  )

  assert.equal(readSkill(db, diffResource.id), undefined, 'untouched owned skill is deleted')
  const keptEdited = readSkill(db, securityResource.id)
  assert.ok(keptEdited, 'modified owned skill is kept')
  assert.equal(keptEdited.name, '我的安全审查')
  assert.equal(keptEdited.body, '# Customized\n\nUser edited these instructions.')
  assert.ok(readSkill(db, userSkill.id), 'user-created skill is untouched')
  assert.ok(readMcp(db, userMcp.id), 'user-created MCP is untouched')
  assert.equal(db.prepare('SELECT 1 FROM studio_plugins WHERE id = ?').get(plugin.id), undefined)
  assert.equal(
    (db.prepare('SELECT COUNT(*) AS n FROM studio_plugin_resources WHERE plugin_id = ?').get(plugin.id) as any).n,
    0,
  )

  /* ---- plugin with a modified MCP preset ---- */
  const second = await install(app, 'incident-response-kit')
  assert.equal(second.statusCode, 201, second.body)
  plugin = second.json().data.item
  const incidentSkills = plugin.resources.filter((entry: any) => entry.type === 'skill')
  const metricsPreset = plugin.resources.find((entry: any) => entry.type === 'mcp_server')
  assert.equal(incidentSkills.length, 2)
  assert.ok(metricsPreset)
  const presetEdit = await inject(
    app,
    'PATCH',
    `${API}/studio/mcp-servers/${metricsPreset.id}`,
    { expectedVersion: 1, url: 'https://metrics.internal.example/mcp' },
    { key: idKey('edit-preset') },
  )
  assert.equal(presetEdit.statusCode, 200, presetEdit.body)

  const removedSecond = await deletePlugin(app, plugin.id, 1)
  assert.equal(removedSecond.statusCode, 200, removedSecond.body)
  const secondResult = removedSecond.json().data
  assert.deepEqual(
    secondResult.removedResources.map((entry: any) => `${entry.type}:${entry.key}`).sort(),
    ['skill:incident-triage', 'skill:postmortem-writer'],
  )
  assert.deepEqual(
    secondResult.preservedResources.map((entry: any) => `${entry.type}:${entry.key}:${entry.reason}`),
    ['mcp_server:metrics-bridge:modified'],
  )
  for (const resource of incidentSkills) {
    assert.equal(readSkill(db, resource.id), undefined, 'untouched owned skill is deleted with its plugin')
  }
  const keptPreset = readMcp(db, metricsPreset.id)
  assert.ok(keptPreset, 'modified MCP preset is preserved')
  assert.equal(keptPreset.url, 'https://metrics.internal.example/mcp')
  assert.equal(keptPreset.credential_ref, null)
  assert.equal(Number(keptPreset.enabled), 0)

  /* ---- clean plugin: both skills and MCP preset are removed ---- */
  const third = await install(app, 'api-contract-kit')
  assert.equal(third.statusCode, 201, third.body)
  plugin = third.json().data.item
  const cleanSkill = plugin.resources.find((entry: any) => entry.type === 'skill')
  const cleanPreset = plugin.resources.find((entry: any) => entry.type === 'mcp_server')
  assert.ok(cleanSkill && cleanPreset)

  // DELETE accepts expectedVersion as a query parameter without a body.
  const removedThird = await deletePlugin(app, plugin.id, 1)
  assert.equal(removedThird.statusCode, 200, removedThird.body)
  const thirdResult = removedThird.json().data
  assert.deepEqual(
    thirdResult.removedResources.map((entry: any) => `${entry.type}:${entry.key}`).sort(),
    ['mcp_server:api-docs', 'skill:openapi-review'],
  )
  assert.deepEqual(thirdResult.preservedResources, [])
  assert.equal(readSkill(db, cleanSkill.id), undefined)
  assert.equal(readMcp(db, cleanPreset.id), undefined)

  // User-created rows and the previously preserved rows all survive.
  assert.ok(readSkill(db, userSkill.id))
  assert.ok(readMcp(db, userMcp.id))
  assert.ok(readSkill(db, securityResource.id))
  assert.ok(readMcp(db, metricsPreset.id))

  const catalog = await inject(app, 'GET', `${API}/studio/plugins/catalog`)
  assert.equal(catalog.json().data.installedCount, 0)
  const installed = await inject(app, 'GET', `${API}/studio/plugins/installed`)
  assert.deepEqual(installed.json().data.items, [])

  // Deleting the already removed plugin yields 404.
  const again = await deletePlugin(app, plugin.id, 1)
  assert.equal(again.statusCode, 404, again.body)
})

test('Studio plugins: install conflicts, validation and body/query validation', async (context) => {
  const { instance, app, db } = await setup('relay-studio-plugins-validation-')
  context.after(instance.close)

  // A pre-existing skill key blocks installation atomically.
  const blocker = await createUserSkill(app, 'readme-writer', '# My README workflow\n\nMine.')
  const conflict = await install(app, 'docs-studio-pack')
  assert.equal(conflict.statusCode, 409, conflict.body)
  assert.equal(conflict.json().error.code, 'SKILL_KEY_CONFLICT')
  assert.deepEqual(conflict.json().error.details.conflicts, [{ type: 'skill', key: 'readme-writer' }])
  assert.equal((db.prepare('SELECT COUNT(*) AS n FROM studio_plugins').get() as any).n, 0)
  assert.equal(
    (db.prepare("SELECT COUNT(*) AS n FROM studio_skills WHERE key = 'adr-writer'").get() as any).n,
    0,
    'failed install creates no partial resources',
  )
  assert.equal(
    (db.prepare('SELECT COUNT(*) AS n FROM studio_plugin_resources').get() as any).n,
    0,
    'failed install leaves no ownership links',
  )

  const unknown = await install(app, 'does-not-exist')
  assert.equal(unknown.statusCode, 404, unknown.body)
  assert.equal(unknown.json().error.code, 'RESOURCE_NOT_FOUND')
  assert.equal(unknown.json().error.details.pluginKey, 'does-not-exist')

  const invalidKey = await install(app, 'Bad Key!')
  assert.equal(invalidKey.statusCode, 400, invalidKey.body)
  assert.equal(invalidKey.json().error.code, 'VALIDATION_ERROR')
  assert.equal(invalidKey.json().error.details.field, 'pluginKey')

  const emptyBody = await inject(app, 'POST', `${API}/studio/plugins/install`, {}, { key: idKey('install') })
  assert.equal(emptyBody.statusCode, 400, emptyBody.body)
  assert.equal(emptyBody.json().error.details.field, 'pluginKey')

  const arbitraryCode = await install(app, 'code-review-suite')
  assert.equal(arbitraryCode.statusCode, 201, arbitraryCode.body)
  const plugin = arbitraryCode.json().data.item

  // The API never accepts manifests, code, URLs or other extra fields.
  for (const payload of [
    { pluginKey: 'code-review-suite', manifest: { code: 'process.exit()' } },
    { pluginKey: 'code-review-suite', code: 'process.exit()' },
    { pluginKey: 'code-review-suite', url: 'https://evil.example/plugin.js' },
    { pluginKey: 'code-review-suite', enabled: false },
  ]) {
    const rejected = await inject(app, 'POST', `${API}/studio/plugins/install`, payload, {
      key: idKey('install'),
    })
    assert.equal(rejected.statusCode, 400, rejected.body)
    assert.equal(rejected.json().error.code, 'VALIDATION_ERROR')
  }

  // Every Studio write requires an Idempotency-Key.
  const noKey = await inject(app, 'POST', `${API}/studio/plugins/install`, {
    pluginKey: 'release-toolkit',
  })
  assert.equal(noKey.statusCode, 400, noKey.body)
  assert.equal(noKey.json().error.code, 'VALIDATION_ERROR')
  assert.equal((db.prepare('SELECT COUNT(*) AS n FROM studio_plugins').get() as any).n, 1)

  const missingId = await deletePlugin(app, 'PLG-nope', 1)
  assert.equal(missingId.statusCode, 404, missingId.body)

  const zeroExpected = await deletePlugin(app, plugin.id, 0)
  assert.equal(zeroExpected.statusCode, 400, zeroExpected.body)
  assert.equal(zeroExpected.json().error.details.field, 'expectedVersion')

  // expectedVersion may also be supplied in the JSON body.
  const bodyVersion = await inject(
    app,
    'DELETE',
    `${API}/studio/plugins/${plugin.id}`,
    { expectedVersion: 1 },
    { key: idKey('delete-plugin') },
  )
  assert.equal(bodyVersion.statusCode, 200, bodyVersion.body)
  assert.equal(bodyVersion.json().data.removed, true)
  assert.ok(readSkill(db, blocker.id), 'user skill with a conflicting key is untouched')
})

test('Studio plugins: agent tokens can read the catalog but never mutate plugins', async (context) => {
  const operatorToken = 'plugin-operator-token-for-tests'
  const agentToken = deriveAgentToken(operatorToken)
  const operatorHeaders = { authorization: `Bearer ${operatorToken}` }
  const agentHeaders = { authorization: `Bearer ${agentToken}` }
  const { instance, app, db } = await setup('relay-studio-plugins-auth-', { authToken: operatorToken })
  context.after(instance.close)

  const anonymous = await inject(app, 'GET', `${API}/studio/plugins/catalog`)
  assert.equal(anonymous.statusCode, 401, anonymous.body)

  const agentCatalog = await inject(app, 'GET', `${API}/studio/plugins/catalog`, undefined, {
    headers: agentHeaders,
  })
  assert.equal(agentCatalog.statusCode, 200, agentCatalog.body)
  assert.equal(agentCatalog.json().data.total, 6)

  const agentInstall = await install(app, 'code-review-suite', idKey('install'), agentHeaders)
  assert.equal(agentInstall.statusCode, 403, agentInstall.body)
  assert.equal(agentInstall.json().error.code, 'FORBIDDEN')
  assert.equal((db.prepare('SELECT COUNT(*) AS n FROM studio_plugins').get() as any).n, 0)
  assert.equal(
    (db.prepare("SELECT COUNT(*) AS n FROM studio_skills WHERE key IN ('diff-review','security-audit')").get() as any).n,
    0,
  )

  const operatorInstall = await install(app, 'code-review-suite', idKey('install'), operatorHeaders)
  assert.equal(operatorInstall.statusCode, 201, operatorInstall.body)
  const plugin = operatorInstall.json().data.item

  const agentPatch = await patchPlugin(
    app,
    plugin.id,
    { expectedVersion: 1, enabled: false },
    idKey('patch-plugin'),
    agentHeaders,
  )
  assert.equal(agentPatch.statusCode, 403, agentPatch.body)
  assert.equal(agentPatch.json().error.code, 'FORBIDDEN')
  assert.equal(Number(readPluginRevision(db, plugin.id)), 1)
  assert.equal(Number((db.prepare('SELECT enabled FROM studio_plugins WHERE id = ?').get(plugin.id) as any).enabled), 1)

  const agentDelete = await deletePlugin(app, plugin.id, 1, idKey('delete-plugin'), agentHeaders)
  assert.equal(agentDelete.statusCode, 403, agentDelete.body)
  assert.ok(db.prepare('SELECT 1 FROM studio_plugins WHERE id = ?').get(plugin.id))

  const agentInstalled = await inject(app, 'GET', `${API}/studio/plugins/installed`, undefined, {
    headers: agentHeaders,
  })
  assert.equal(agentInstalled.statusCode, 200, agentInstalled.body)
  assert.equal(agentInstalled.json().data.items.length, 1)

  // The operator token still has full control.
  const operatorPatch = await patchPlugin(
    app,
    plugin.id,
    { expectedVersion: 1, enabled: false },
    idKey('patch-plugin'),
    operatorHeaders,
  )
  assert.equal(operatorPatch.statusCode, 200, operatorPatch.body)
  assert.equal(operatorPatch.json().data.item.enabled, false)
  const operatorDelete = await deletePlugin(app, plugin.id, 2, idKey('delete-plugin'), operatorHeaders)
  assert.equal(operatorDelete.statusCode, 200, operatorDelete.body)
  assert.equal(db.prepare('SELECT 1 FROM studio_plugins WHERE id = ?').get(plugin.id), undefined)
})
