import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { parseArgv } from '../../cli/args.mjs'
import { parseJson, runCli } from './helpers.mjs'

function makeTempRoot(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'matrix-plugin-cli-'))
  t.after(() => {
    fs.rmSync(root, { recursive: true, force: true })
  })
  return root
}

function readJsonFile(file) {
  return JSON.parse(fs.readFileSync(file, 'utf8'))
}

function writeJsonFile(file, value) {
  fs.mkdirSync(path.dirname(file), { recursive: true })
  fs.writeFileSync(file, `${JSON.stringify(value, null, 2)}\n`, 'utf8')
}

async function createScaffold(dir, args = []) {
  return runCli(['plugin', 'create', dir, ...args])
}

test('plugin flags parse and help documents the declarative toolchain', async () => {
  const parsed = parseArgv([
    'plugin',
    'create',
    'some-dir',
    '--template',
    'bundle',
    '--force',
    '--json',
  ])
  assert.deepEqual(parsed.positionals, ['plugin', 'create', 'some-dir'])
  assert.deepEqual(parsed.flags.get('--template'), ['bundle'])
  assert.deepEqual(parsed.flags.get('--force'), ['true'])
  assert.deepEqual(parsed.flags.get('--json'), ['true'])

  const dev = parseArgv(['plugin', 'dev', 'some-dir', '--once', '--dir', 'ignored'])
  assert.deepEqual(dev.flags.get('--once'), ['true'])
  assert.deepEqual(dev.flags.get('--dir'), ['ignored'])

  const generalHelp = await runCli(['--help'])
  assert.equal(generalHelp.code, 0, generalHelp.stderr)
  assert.match(generalHelp.stdout, /plugin create\|validate\|inspect\|test\|dev/)
  const pluginHelp = await runCli(['plugin', '--help'])
  assert.equal(pluginHelp.code, 0, pluginHelp.stderr)
  assert.match(pluginHelp.stdout, /plugin validate/)
  assert.match(pluginHelp.stdout, /matrix-plugin\.json/)
  assert.match(pluginHelp.stdout, /PLUGIN_INVALID/)
  assert.match(pluginHelp.stdout, /--template skill\|mcp\|bundle/)
  assert.match(pluginHelp.stdout, /--once/)
  assert.match(pluginHelp.stdout, /SIGINT/)
})

test('plugin create generates skill, mcp and bundle declarative scaffolds without network', async (t) => {
  const root = makeTempRoot(t)
  const cases = [
    { template: 'skill', expect: { skills: 1, mcpServers: 0, workflows: 0 } },
    { template: 'mcp', expect: { skills: 0, mcpServers: 1, workflows: 0 } },
    { template: 'bundle', expect: { skills: 1, mcpServers: 1, workflows: 1 } },
  ]
  for (const item of cases) {
    const dir = path.join(root, `demo-${item.template}-plugin`)
    const created = await createScaffold(dir, ['--template', item.template, '--json'])
    assert.equal(created.code, 0, created.stderr)
    const data = parseJson(created.stdout).data
    assert.equal(data.created, true)
    assert.equal(data.template, item.template)
    assert.equal(data.pluginId, `demo-${item.template}-plugin`)
    assert.equal(data.valid, true, JSON.stringify(data.issues))
    assert.match(data.fingerprint, /^sha256:[0-9a-f]{64}$/)
    assert.ok(data.files.includes('matrix-plugin.json'))
    assert.ok(data.files.includes('README.md'))
    for (const file of data.files) {
      assert.ok(
        file.endsWith('.md') || file.endsWith('.json'),
        `脚手架不应包含可执行/未知文件：${file}`,
      )
      assert.ok(fs.existsSync(path.join(dir, file)))
    }
    if (item.template !== 'mcp') {
      assert.ok(data.files.some((file) => file.endsWith('SKILL.md')))
    }
    if (item.template !== 'skill') {
      assert.ok(data.files.includes('mcp/example.json'))
      const preset = readJsonFile(path.join(dir, 'mcp/example.json'))
      assert.equal(preset.enabled, false)
      assert.equal(preset.transport, 'http')
    }
    const manifest = readJsonFile(path.join(dir, 'matrix-plugin.json'))
    assert.equal(manifest.id, data.pluginId)
    assert.equal(manifest.version, '1.0.0')
    assert.ok(Array.isArray(manifest.resources.permissions))

    // Validate/inspect/dev --once must not touch the network (unreachable base URL).
    const env = { MATRIX_API_BASE: 'http://127.0.0.1:1' }
    const validated = await runCli(['plugin', 'validate', dir, '--json'], { env })
    assert.equal(validated.code, 0, validated.stderr)
    const validatedData = parseJson(validated.stdout).data
    assert.equal(validatedData.valid, true)
    assert.equal(validatedData.fingerprint, data.fingerprint)
    assert.deepEqual(validatedData.issues, [])

    const inspected = await runCli(['plugin', 'inspect', dir, '--json'], { env })
    assert.equal(inspected.code, 0, inspected.stderr)
    const inspectedData = parseJson(inspected.stdout).data
    assert.equal(inspectedData.valid, true)
    assert.equal(inspectedData.fingerprint, data.fingerprint)
    assert.equal(inspectedData.counts.skills, item.expect.skills)
    assert.equal(inspectedData.counts.mcpServers, item.expect.mcpServers)
    assert.equal(inspectedData.counts.workflows, item.expect.workflows)
    assert.deepEqual(inspectedData.permissions, manifest.resources.permissions)
    if (item.template !== 'mcp') {
      assert.equal(inspectedData.resources.skills[0].path, 'skills/demo-skill/SKILL.md')
      assert.equal(inspectedData.resources.skills[0].title.length > 0, true)
    }
    if (item.template !== 'skill') {
      assert.equal(inspectedData.resources.mcpServers[0].transport, 'http')
      assert.equal(inspectedData.resources.mcpServers[0].key, 'example-http')
    }
    if (item.template === 'bundle') {
      assert.equal(inspectedData.resources.workflows[0].steps, 3)
    }
  }

  // Default template is skill; --dir works; nested missing directories are created.
  const viaDir = path.join(root, 'nested', 'dir-flag-plugin')
  const created = await runCli(['plugin', 'create', '--dir', viaDir, '--json'])
  assert.equal(created.code, 0, created.stderr)
  const createdData = parseJson(created.stdout).data
  assert.equal(createdData.template, 'skill')
  assert.equal(createdData.pluginId, 'dir-flag-plugin')
  assert.equal(createdData.valid, true)

  // Human output is readable.
  const human = await runCli(['plugin', 'inspect', viaDir])
  assert.equal(human.code, 0, human.stderr)
  assert.match(human.stdout, /dir-flag-plugin/)
  assert.match(human.stdout, /sha256:/)
  assert.match(human.stdout, /SKILL\.md/)
})

test('plugin create refuses non-empty dirs unless --force and rejects invalid templates', async (t) => {
  const root = makeTempRoot(t)
  const dir = path.join(root, 'existing-plugin')
  fs.mkdirSync(dir, { recursive: true })
  fs.writeFileSync(path.join(dir, 'notes.md'), '# keep me\n', 'utf8')

  const refused = await createScaffold(dir, ['--json'])
  assert.equal(refused.code, 1)
  const refusedError = parseJson(refused.stderr).error
  assert.equal(refusedError.code, 'PLUGIN_DIR_NOT_EMPTY')
  assert.ok(!fs.existsSync(path.join(dir, 'matrix-plugin.json')))

  const forced = await createScaffold(dir, ['--force', '--json'])
  assert.equal(forced.code, 0, forced.stderr)
  const forcedData = parseJson(forced.stdout).data
  assert.equal(forcedData.valid, true, JSON.stringify(forcedData.issues))
  assert.equal(fs.readFileSync(path.join(dir, 'notes.md'), 'utf8'), '# keep me\n')

  const invalidTemplateDir = path.join(root, 'bad-template')
  const badTemplate = await createScaffold(invalidTemplateDir, ['--template', 'code', '--json'])
  assert.equal(badTemplate.code, 2)
  assert.equal(parseJson(badTemplate.stderr).error.code, 'USAGE')
  assert.ok(!fs.existsSync(invalidTemplateDir))

  const missingDir = await runCli(['plugin', 'validate', '--json'])
  assert.equal(missingDir.code, 2)
  assert.equal(parseJson(missingDir.stderr).error.code, 'USAGE')

  const bothDirs = await runCli(['plugin', 'validate', dir, '--dir', dir, '--json'])
  assert.equal(bothDirs.code, 2)
  assert.equal(parseJson(bothDirs.stderr).error.code, 'USAGE')

  const badSub = await runCli(['plugin', 'nope', dir, '--json'])
  assert.equal(badSub.code, 2)
  assert.equal(parseJson(badSub.stderr).error.code, 'USAGE')
})

test('plugin validate rejects schema, executable, traversal and symlink issues with structured errors', async (t) => {
  const root = makeTempRoot(t)
  const pluginDir = path.join(root, 'invalid-plugin')
  assert.equal((await createScaffold(pluginDir, ['--json'])).code, 0)

  const manifestPath = path.join(pluginDir, 'matrix-plugin.json')

  // Executable file
  fs.writeFileSync(path.join(pluginDir, 'evil.js'), 'console.log("no")', 'utf8')
  let result = await runCli(['plugin', 'validate', pluginDir, '--json'])
  assert.equal(result.code, 1)
  let error = parseJson(result.stderr).error
  assert.equal(error.code, 'PLUGIN_INVALID')
  assert.ok(
    error.details.issues.some(
      (issue) => issue.code === 'EXECUTABLE_FILE' && issue.path === 'evil.js',
    ),
    JSON.stringify(error.details.issues),
  )
  const humanFail = await runCli(['plugin', 'validate', pluginDir])
  assert.equal(humanFail.code, 1)
  assert.match(humanFail.stderr, /EXECUTABLE_FILE/)
  assert.match(humanFail.stderr, /evil\.js/)
  fs.rmSync(path.join(pluginDir, 'evil.js'))

  // Shebang content in markdown
  fs.writeFileSync(path.join(pluginDir, 'README.md'), '#!/bin/sh\necho hi\n', 'utf8')
  result = await runCli(['plugin', 'validate', pluginDir, '--json'])
  assert.equal(result.code, 1)
  error = parseJson(result.stderr).error
  assert.ok(error.details.issues.some((issue) => issue.code === 'EXECUTABLE_CONTENT'))

  // Traversal resource reference
  const manifest = readJsonFile(manifestPath)
  manifest.resources.skills = ['../outside/SKILL.md']
  writeJsonFile(manifestPath, manifest)
  result = await runCli(['plugin', 'validate', pluginDir, '--json'])
  assert.equal(result.code, 1)
  error = parseJson(result.stderr).error
  assert.ok(error.details.issues.some((issue) => issue.code === 'PATH_TRAVERSAL'))

  // Schema error with field explanation
  manifest.id = 'Bad ID!'
  manifest.version = 'not-semver'
  manifest.script = 'index.js'
  writeJsonFile(manifestPath, manifest)
  result = await runCli(['plugin', 'validate', pluginDir, '--json'])
  assert.equal(result.code, 1)
  error = parseJson(result.stderr).error
  const schemaIssues = error.details.issues.filter((issue) => issue.code === 'MANIFEST_SCHEMA')
  assert.ok(schemaIssues.length >= 3, JSON.stringify(error.details.issues))
  assert.ok(schemaIssues.some((issue) => issue.path === 'matrix-plugin.json' && /id:/.test(issue.message)))
  assert.ok(schemaIssues.some((issue) => /version:/.test(issue.message)))
  assert.ok(schemaIssues.some((issue) => /script:/.test(issue.message)))

  // Missing manifest
  const emptyDir = path.join(root, 'empty-plugin')
  fs.mkdirSync(emptyDir)
  result = await runCli(['plugin', 'validate', emptyDir, '--json'])
  assert.equal(result.code, 1)
  error = parseJson(result.stderr).error
  assert.ok(error.details.issues.some((issue) => issue.code === 'MANIFEST_MISSING'))

  // Symlink (junction on Windows works without admin privileges)
  const symlinkDir = path.join(root, 'symlink-plugin')
  assert.equal((await createScaffold(symlinkDir, ['--json'])).code, 0)
  const outside = path.join(root, 'outside')
  fs.mkdirSync(outside, { recursive: true })
  fs.writeFileSync(path.join(outside, 'SKILL.md'), '# Outside\n', 'utf8')
  try {
    fs.symlinkSync(outside, path.join(symlinkDir, 'linked'), process.platform === 'win32' ? 'junction' : 'dir')
    result = await runCli(['plugin', 'validate', symlinkDir, '--json'])
    assert.equal(result.code, 1)
    error = parseJson(result.stderr).error
    assert.ok(error.details.issues.some((issue) => issue.code === 'SYMLINK_NOT_ALLOWED'))
  } catch (symlinkError) {
    t.diagnostic(`跳过符号链接断言：${symlinkError.message}`)
  }
})

test('plugin fingerprint is deterministic across copies and plugin test/dev --once run isolated dry-runs', async (t) => {
  const root = makeTempRoot(t)
  const dirA = path.join(root, 'fingerprint-plugin')
  assert.equal((await createScaffold(dirA, ['--json'])).code, 0)
  const dirB = path.join(root, 'fingerprint-plugin-copy')
  fs.cpSync(dirA, dirB, { recursive: true })

  const validateA = await runCli(['plugin', 'validate', dirA, '--json'])
  const validateB = await runCli(['plugin', 'validate', '--dir', dirB, '--json'])
  assert.equal(validateA.code, 0, validateA.stderr)
  assert.equal(validateB.code, 0, validateB.stderr)
  const fingerprintA = parseJson(validateA.stdout).data.fingerprint
  const fingerprintB = parseJson(validateB.stdout).data.fingerprint
  assert.equal(fingerprintA, fingerprintB)

  fs.appendFileSync(path.join(dirB, 'README.md'), '\nchanged\n', 'utf8')
  const changed = await runCli(['plugin', 'validate', dirB, '--json'])
  assert.equal(changed.code, 0, changed.stderr)
  assert.notEqual(parseJson(changed.stdout).data.fingerprint, fingerprintA)

  const env = { MATRIX_API_BASE: 'http://127.0.0.1:1' }
  const testResult = await runCli(['plugin', 'test', dirA, '--json'], { env })
  assert.equal(testResult.code, 0, testResult.stderr)
  const testData = parseJson(testResult.stdout).data
  assert.equal(testData.ok, true)
  assert.equal(testData.isolated, true)
  assert.equal(testData.network, false)
  assert.deepEqual(testData.residuals, [])
  assert.deepEqual(
    testData.steps.map((step) => step.step),
    ['validate', 'install', 'enable', 'uninstall', 'rollback'],
  )
  assert.ok(testData.steps.every((step) => step.ok), JSON.stringify(testData.steps))
  assert.equal(testData.fingerprint, fingerprintA)

  const testHuman = await runCli(['plugin', 'test', dirA], { env })
  assert.equal(testHuman.code, 0, testHuman.stderr)
  assert.match(testHuman.stdout, /dry-run 测试通过/)
  assert.match(testHuman.stdout, /rollback/)

  const devOnce = await runCli(['plugin', 'dev', dirA, '--once', '--json'], { env })
  assert.equal(devOnce.code, 0, devOnce.stderr)
  const devData = parseJson(devOnce.stdout).data
  assert.equal(devData.mode, 'once')
  assert.equal(devData.watched, false)
  assert.equal(devData.ok, true)
  assert.equal(devData.valid, true)
  assert.equal(devData.fingerprint, fingerprintA)
  assert.equal(devData.steps.length, 5)

  // Invalid plugin fails validate/test/dev --once with stable exit code 1.
  fs.writeFileSync(path.join(dirA, 'install.mjs'), 'process.exit(1)', 'utf8')
  for (const args of [
    ['plugin', 'validate', dirA, '--json'],
    ['plugin', 'inspect', dirA, '--json'],
    ['plugin', 'test', dirA, '--json'],
    ['plugin', 'dev', dirA, '--once', '--json'],
  ]) {
    const failed = await runCli(args, { env })
    assert.equal(failed.code, 1, args.join(' '))
    const err = parseJson(failed.stderr).error
    assert.equal(err.code, 'PLUGIN_INVALID', args.join(' '))
    assert.ok(err.details.issues.some((issue) => issue.code === 'EXECUTABLE_FILE'))
  }
})
