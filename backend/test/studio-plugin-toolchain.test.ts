import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import test, { type TestContext } from 'node:test'
import {
  PLUGIN_MANIFEST_FILENAME,
  dryRunPluginTest,
  inspectPluginDirectory,
  normalizePluginResourcePath,
  validatePluginDirectory,
} from '../src/studio/plugin-toolchain.js'

function makeTempDir(t: TestContext, prefix = 'matrix-plugin-toolchain-'): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix))
  t.after(() => {
    fs.rmSync(dir, { recursive: true, force: true })
  })
  return dir
}

interface FixtureOptions {
  manifest?: Record<string, unknown>
  skipManifest?: boolean
  files?: Record<string, string>
}

function writeFiles(root: string, files: Record<string, string>): void {
  for (const [relPath, content] of Object.entries(files)) {
    const absPath = path.join(root, ...relPath.split('/'))
    fs.mkdirSync(path.dirname(absPath), { recursive: true })
    fs.writeFileSync(absPath, content, 'utf8')
  }
}

function validManifest(): Record<string, unknown> {
  return {
    id: 'acme-review-kit',
    name: 'Acme Review Kit',
    version: '1.2.3',
    description: 'Declarative review skills, MCP preset and workflow.',
    resources: {
      skills: ['skills/diff-review/SKILL.md'],
      mcpServers: ['mcp/api-docs.json'],
      workflows: ['workflows/review.json'],
      permissions: ['skills:install', 'mcp:preset', 'workflows:install'],
    },
  }
}

function validFiles(manifest: Record<string, unknown>): Record<string, string> {
  return {
    [PLUGIN_MANIFEST_FILENAME]: JSON.stringify(manifest, null, 2),
    'skills/diff-review/SKILL.md': '# Diff Review\n\nReview every hunk and cite evidence.\n',
    'mcp/api-docs.json': JSON.stringify({
      key: 'api-docs',
      name: 'API Docs MCP',
      description: 'Placeholder preset installed disabled.',
      transport: 'http',
      url: 'https://mcp.example.invalid/api-docs',
      enabled: false,
      requiresSetup: true,
    }),
    'workflows/review.json': JSON.stringify({
      key: 'review-flow',
      name: 'Review Flow',
      description: 'Two declarative review steps.',
      steps: ['Read the diff', 'Summarize risks with evidence'],
    }),
    'README.md': '# Acme Review Kit\n\nDeclarative files only.\n',
  }
}

function makePlugin(t: TestContext, options: FixtureOptions = {}): string {
  const dir = makeTempDir(t)
  const manifest = options.manifest ?? validManifest()
  const files = { ...validFiles(manifest), ...(options.files ?? {}) }
  if (options.skipManifest) delete files[PLUGIN_MANIFEST_FILENAME]
  writeFiles(dir, files)
  return dir
}

function issueCodes(dir: string): string[] {
  return validatePluginDirectory(dir).issues.map((issue) => issue.code)
}

test('validate accepts a declarative plugin and inspect summarizes resources, permissions and fingerprint', (t) => {
  const dir = makePlugin(t)
  const result = validatePluginDirectory(dir)
  assert.equal(result.valid, true, JSON.stringify(result.issues))
  assert.deepEqual(result.issues, [])
  assert.equal(result.pluginId, 'acme-review-kit')
  assert.equal(result.manifest?.version, '1.2.3')
  assert.match(result.fingerprint ?? '', /^sha256:[0-9a-f]{64}$/)
  assert.deepEqual(
    result.files.map((file) => file.path),
    [
      'README.md',
      'matrix-plugin.json',
      'mcp/api-docs.json',
      'skills/diff-review/SKILL.md',
      'workflows/review.json',
    ],
  )
  for (const file of result.files) {
    assert.match(file.sha256, /^[0-9a-f]{64}$/)
    assert.ok(file.size > 0)
  }

  const inspected = inspectPluginDirectory(dir)
  assert.equal(inspected.valid, true)
  assert.equal(inspected.fingerprint, result.fingerprint)
  assert.deepEqual(inspected.permissions, ['skills:install', 'mcp:preset', 'workflows:install'])
  assert.deepEqual(inspected.counts, { skills: 1, mcpServers: 1, workflows: 1, files: 5 })
  assert.deepEqual(inspected.resources.skills, [
    { path: 'skills/diff-review/SKILL.md', title: 'Diff Review' },
  ])
  assert.deepEqual(inspected.resources.mcpServers, [
    {
      path: 'mcp/api-docs.json',
      key: 'api-docs',
      name: 'API Docs MCP',
      transport: 'http',
      url: 'https://mcp.example.invalid/api-docs',
    },
  ])
  assert.deepEqual(inspected.resources.workflows, [
    { path: 'workflows/review.json', key: 'review-flow', name: 'Review Flow', steps: 2 },
  ])
})

test('manifest schema is strict about required fields, safe id/version and bounded resources', (t) => {
  const badCases: Array<{ label: string; patch: Record<string, unknown> }> = [
    { label: 'unknown top-level key', patch: { script: 'index.js' } },
    { label: 'unsafe id with slash', patch: { id: '../evil' } },
    { label: 'uppercase id', patch: { id: 'AcmeKit' } },
    { label: 'double-dot id', patch: { id: 'acme..kit' } },
    { label: 'bad version', patch: { version: 'v1' } },
    { label: 'empty name', patch: { name: '   ' } },
    { label: 'overlong description', patch: { description: 'x'.repeat(501) } },
    { label: 'unknown resources key', patch: { resources: { skills: [], scripts: ['x.js'] } } },
    { label: 'too many permissions', patch: { resources: { permissions: Array.from({ length: 17 }, (_, i) => `cap:${i}`) } } },
    { label: 'non-string skill entry', patch: { resources: { skills: [123] } } },
  ]
  for (const item of badCases) {
    const manifest = { ...validManifest(), ...item.patch }
    const dir = makePlugin(t, { manifest })
    const result = validatePluginDirectory(dir)
    assert.equal(result.valid, false, `${item.label} 应校验失败`)
    assert.ok(
      result.issues.some((issue) => issue.code === 'MANIFEST_SCHEMA' && issue.path === 'matrix-plugin.json'),
      `${item.label}: ${JSON.stringify(result.issues)}`,
    )
  }

  const missingDir = makeTempDir(t)
  const missing = validatePluginDirectory(missingDir)
  assert.equal(missing.valid, false)
  assert.ok(missing.issues.some((issue) => issue.code === 'MANIFEST_MISSING'))

  const invalidJsonDir = makeTempDir(t)
  writeFiles(invalidJsonDir, { [PLUGIN_MANIFEST_FILENAME]: '{"id":' })
  const invalidJson = validatePluginDirectory(invalidJsonDir)
  assert.equal(invalidJson.valid, false)
  assert.ok(invalidJson.issues.some((issue) => issue.code === 'MANIFEST_INVALID_JSON'))

  const nonexistent = path.join(makeTempDir(t), 'missing-plugin')
  const missingPluginDir = validatePluginDirectory(nonexistent)
  assert.equal(missingPluginDir.valid, false)
  assert.equal(missingPluginDir.fingerprint, null)
  assert.ok(missingPluginDir.issues.some((issue) => issue.code === 'DIR_NOT_FOUND'))
})

test('rejects executable, shebang, unknown files and unsafe/undeclared permissions', (t) => {
  for (const [file, code] of [
    ['index.js', 'EXECUTABLE_FILE'],
    ['postinstall.mjs', 'EXECUTABLE_FILE'],
    ['tool.ts', 'EXECUTABLE_FILE'],
    ['run.sh', 'EXECUTABLE_FILE'],
    ['payload.exe', 'EXECUTABLE_FILE'],
    ['notes.txt', 'UNKNOWN_FILE_TYPE'],
    ['script.md', 'EXECUTABLE_CONTENT'],
  ] as const) {
    const content = file === 'script.md' ? '#!/bin/sh\necho hi\n' : 'malicious'
    const dir = makePlugin(t, { files: { [file]: content } })
    const result = validatePluginDirectory(dir)
    assert.equal(result.valid, false, file)
    assert.ok(
      result.issues.some((issue) => issue.code === code && issue.path === file),
      `${file}: ${JSON.stringify(result.issues)}`,
    )
  }

  const unsafePermissionDir = makePlugin(t, {
    manifest: {
      ...validManifest(),
      resources: { ...(validManifest().resources as Record<string, unknown>), permissions: ['skills:install', 'commands:exec'] },
    },
  })
  const unsafeResult = validatePluginDirectory(unsafePermissionDir)
  assert.equal(unsafeResult.valid, false)
  assert.ok(unsafeResult.issues.some((issue) => issue.code === 'UNSAFE_PERMISSION'))
})

test('rejects traversal/absolute references, missing resources, duplicates and type mismatches', (t) => {
  const resourceCases: Array<{
    label: string
    resources: Record<string, unknown>
    code: string
  }> = [
    { label: 'parent traversal', resources: { skills: ['../outside/SKILL.md'] }, code: 'PATH_TRAVERSAL' },
    { label: 'nested traversal', resources: { skills: ['skills/../../secret/SKILL.md'] }, code: 'PATH_TRAVERSAL' },
    { label: 'windows traversal', resources: { skills: ['..\\outside\\SKILL.md'] }, code: 'PATH_TRAVERSAL' },
    { label: 'absolute posix', resources: { skills: ['/etc/passwd.md'] }, code: 'PATH_TRAVERSAL' },
    { label: 'absolute windows', resources: { skills: ['C:\\temp\\SKILL.md'] }, code: 'PATH_TRAVERSAL' },
    { label: 'missing resource', resources: { skills: ['skills/missing/SKILL.md'] }, code: 'RESOURCE_NOT_FOUND' },
    { label: 'skill must be markdown', resources: { skills: ['mcp/api-docs.json'] }, code: 'RESOURCE_TYPE_MISMATCH' },
    { label: 'mcp must be json', resources: { mcpServers: ['README.md'] }, code: 'RESOURCE_TYPE_MISMATCH' },
    { label: 'duplicate skill path', resources: { skills: ['skills/diff-review/SKILL.md', 'skills/diff-review/SKILL.md'] }, code: 'RESOURCE_DUPLICATE' },
    { label: 'manifest self reference', resources: { mcpServers: ['matrix-plugin.json'] }, code: 'RESOURCE_INVALID' },
  ]
  for (const item of resourceCases) {
    const manifest = { ...validManifest(), resources: item.resources }
    const dir = makePlugin(t, { manifest })
    const result = validatePluginDirectory(dir)
    assert.equal(result.valid, false, item.label)
    assert.ok(
      result.issues.some((issue) => issue.code === item.code),
      `${item.label}: ${JSON.stringify(result.issues)}`,
    )
  }

  assert.deepEqual(normalizePluginResourcePath('skills\\demo\\SKILL.md'), {
    ok: true,
    path: 'skills/demo/SKILL.md',
  })
  assert.equal(normalizePluginResourcePath('../x.md').ok, false)
})

test('MCP presets and workflows reject executable or malformed declarative content', (t) => {
  const mcpWithCommand = makePlugin(t, {
    files: {
      'mcp/api-docs.json': JSON.stringify({
        name: 'Stdio MCP',
        transport: 'stdio',
        command: 'node',
        args: ['server.js'],
      }),
    },
  })
  const mcpResult = validatePluginDirectory(mcpWithCommand)
  assert.equal(mcpResult.valid, false)
  assert.ok(mcpResult.issues.filter((issue) => issue.code === 'RESOURCE_INVALID').length >= 2)

  const mcpEnabled = makePlugin(t, {
    files: {
      'mcp/api-docs.json': JSON.stringify({
        name: 'Auto Enabled',
        transport: 'http',
        url: 'https://mcp.example.invalid/mcp',
        enabled: true,
      }),
    },
  })
  assert.ok(issueCodes(mcpEnabled).includes('RESOURCE_INVALID'))

  const badSkill = makePlugin(t, { files: { 'skills/diff-review/SKILL.md': 'no heading here\n' } })
  assert.ok(issueCodes(badSkill).includes('RESOURCE_INVALID'))

  const badWorkflow = makePlugin(t, {
    files: { 'workflows/review.json': JSON.stringify({ name: 'Bad', steps: [], script: 'x' }) },
  })
  assert.ok(issueCodes(badWorkflow).includes('RESOURCE_INVALID'))

  const badUnreferencedJson = makePlugin(t, { files: { 'extra/data.json': '{ not json' } })
  assert.ok(issueCodes(badUnreferencedJson).includes('RESOURCE_INVALID'))
})

test('rejects symlinks anywhere in the plugin package (skips only when OS denies symlink creation)', (t) => {
  const dir = makePlugin(t)
  const outside = makeTempDir(t, 'matrix-plugin-outside-')
  fs.writeFileSync(path.join(outside, 'SKILL.md'), '# Outside\n\ntext\n', 'utf8')
  const linkPath = path.join(dir, 'skills', 'linked')
  try {
    fs.symlinkSync(outside, linkPath, process.platform === 'win32' ? 'junction' : 'dir')
  } catch (error) {
    t.diagnostic(`跳过符号链接创建（当前系统权限不足）：${error instanceof Error ? error.message : String(error)}`)
    return
  }
  const result = validatePluginDirectory(dir)
  assert.equal(result.valid, false)
  assert.ok(
    result.issues.some((issue) => issue.code === 'SYMLINK_NOT_ALLOWED' && issue.path === 'skills/linked'),
    JSON.stringify(result.issues),
  )
})

test('fingerprint is deterministic across copies and changes when content changes', (t) => {
  const dirA = makePlugin(t)
  const dirB = makeTempDir(t)
  fs.cpSync(dirA, dirB, { recursive: true })

  const first = validatePluginDirectory(dirA)
  const second = validatePluginDirectory(dirB)
  assert.equal(first.valid, true)
  assert.equal(second.valid, true)
  assert.equal(first.fingerprint, second.fingerprint)

  // Re-writing the same content in a different order keeps the fingerprint stable.
  const manifest = fs.readFileSync(path.join(dirB, PLUGIN_MANIFEST_FILENAME), 'utf8')
  fs.rmSync(dirB, { recursive: true, force: true })
  fs.mkdirSync(dirB, { recursive: true })
  fs.mkdirSync(path.join(dirB, 'skills', 'diff-review'), { recursive: true })
  fs.mkdirSync(path.join(dirB, 'mcp'), { recursive: true })
  fs.mkdirSync(path.join(dirB, 'workflows'), { recursive: true })
  fs.writeFileSync(path.join(dirB, PLUGIN_MANIFEST_FILENAME), manifest, 'utf8')
  fs.writeFileSync(path.join(dirB, 'workflows', 'review.json'), fs.readFileSync(path.join(dirA, 'workflows', 'review.json')))
  fs.writeFileSync(path.join(dirB, 'skills', 'diff-review', 'SKILL.md'), fs.readFileSync(path.join(dirA, 'skills', 'diff-review', 'SKILL.md')))
  fs.writeFileSync(path.join(dirB, 'mcp', 'api-docs.json'), fs.readFileSync(path.join(dirA, 'mcp', 'api-docs.json')))
  fs.writeFileSync(path.join(dirB, 'README.md'), fs.readFileSync(path.join(dirA, 'README.md')))
  assert.equal(validatePluginDirectory(dirB).fingerprint, first.fingerprint)

  fs.appendFileSync(path.join(dirB, 'README.md'), '\nextra line\n')
  const changed = validatePluginDirectory(dirB)
  assert.equal(changed.valid, true)
  assert.notEqual(changed.fingerprint, first.fingerprint)
})

test('dryRunPluginTest simulates install → enable → uninstall → rollback in an isolated temp dataDir', (t) => {
  const dir = makePlugin(t)
  const before = fs.readFileSync(path.join(dir, PLUGIN_MANIFEST_FILENAME), 'utf8')
  const result = dryRunPluginTest(dir)
  assert.equal(result.ok, true, JSON.stringify(result))
  assert.equal(result.pluginId, 'acme-review-kit')
  assert.equal(result.isolated, true)
  assert.equal(result.network, false)
  assert.deepEqual(result.residuals, [])
  assert.deepEqual(
    result.steps.map((step) => step.step),
    ['validate', 'install', 'enable', 'uninstall', 'rollback'],
  )
  for (const step of result.steps) {
    assert.equal(step.ok, true, `${step.step}: ${step.detail}`)
    assert.ok(step.detail.length > 0)
  }
  assert.equal(fs.readFileSync(path.join(dir, PLUGIN_MANIFEST_FILENAME), 'utf8'), before)
  assert.equal(validatePluginDirectory(dir).valid, true)

  // Invalid plugins fail at the validate step without creating a sandbox install.
  const invalidDir = makePlugin(t, { files: { 'index.js': 'console.log(1)' } })
  const failed = dryRunPluginTest(invalidDir)
  assert.equal(failed.ok, false)
  assert.equal(failed.steps.length, 1)
  assert.equal(failed.steps[0]?.step, 'validate')
  assert.equal(failed.steps[0]?.ok, false)
  assert.ok(failed.issues.some((issue) => issue.code === 'EXECUTABLE_FILE'))
})
