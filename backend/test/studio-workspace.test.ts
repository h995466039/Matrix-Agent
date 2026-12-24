import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import test from 'node:test'
import type { TestContext } from 'node:test'
import { StudioLockService } from '../src/studio/locks.js'
import { WORKSPACE_LIMITS } from '../src/studio/workspace-routes.js'
import { sha256 } from '../src/util.js'
import { createTempGitRepo, createTestApp, makeTempDir } from './helper.js'

type TestInstance = Awaited<ReturnType<typeof createTestApp>>
type TestApp = TestInstance['app']

function key(prefix: string): string {
  return `${prefix}-${Math.random().toString(36).slice(2)}`
}

function query(params: Record<string, string | number | undefined>): string {
  const search = new URLSearchParams()
  for (const [name, value] of Object.entries(params)) {
    if (value !== undefined) search.set(name, String(value))
  }
  return `?${search.toString()}`
}

async function registerRepo(app: TestApp, root: string, code: string) {
  const repo = createTempGitRepo(root, code.toLowerCase())
  const response = await app.inject({
    method: 'POST',
    url: '/api/v1/projects',
    payload: { code, name: `${code} Repo`, path: repo, allowedHarnesses: ['PI'] },
  })
  assert.equal(response.statusCode, 201, response.body)
  return {
    repo,
    project: response.json().data.project as { id: string; code: string; path: string },
  }
}

async function createConversation(app: TestApp, projectIds: string[]) {
  const created = await app.inject({
    method: 'POST',
    url: '/api/v1/studio/conversations',
    headers: { 'idempotency-key': key('create') },
    payload: {},
  })
  assert.equal(created.statusCode, 201, created.body)
  const conversation = created.json().data.conversation as { id: string; revision: number }
  if (projectIds.length > 0) {
    const attached = await app.inject({
      method: 'POST',
      url: `/api/v1/studio/conversations/${conversation.id}/projects`,
      headers: { 'idempotency-key': key('attach') },
      payload: {
        expectedConversationRevision: conversation.revision,
        projectIds,
        purpose: 'Workspace editor tests',
      },
    })
    assert.equal(attached.statusCode, 200, attached.body)
  }
  return conversation.id
}

async function readFileRequest(
  app: TestApp,
  conversationId: string,
  projectId: string,
  filePath: string,
) {
  return app.inject({
    method: 'GET',
    url: `/api/v1/studio/conversations/${conversationId}/workspace/file${query({ projectId, path: filePath })}`,
  })
}

async function saveFileRequest(
  app: TestApp,
  conversationId: string,
  payload: Record<string, unknown>,
  idempotencyKey: string = key('save'),
) {
  return app.inject({
    method: 'PUT',
    url: `/api/v1/studio/conversations/${conversationId}/workspace/file`,
    headers: { 'idempotency-key': idempotencyKey },
    payload,
  })
}

async function setup(context: TestContext) {
  const root = makeTempDir('relay-studio-workspace-')
  const instance = await createTestApp(root)
  context.after(instance.close)
  const { app, services } = instance

  const { repo, project } = await registerRepo(app, root, 'ORDERS')
  const { project: foreignProject } = await registerRepo(app, root, 'FOREIGN')

  const srcDir = path.join(repo, 'src')
  const nestedDir = path.join(srcDir, 'nested')
  fs.mkdirSync(nestedDir, { recursive: true })
  fs.writeFileSync(path.join(srcDir, 'app.ts'), "export const app = 'orders'\n", 'utf8')
  fs.writeFileSync(path.join(nestedDir, 'util.ts'), 'export const util = (value: number) => value + 1\n', 'utf8')
  fs.writeFileSync(path.join(repo, 'notes.txt'), 'first line\nsecond line\n', 'utf8')
  fs.writeFileSync(path.join(repo, '.gitignore'), 'node_modules/\n.env\n', 'utf8')
  fs.writeFileSync(path.join(repo, '.env'), 'ORDERS_TOKEN=do-not-expose\n', 'utf8')
  fs.writeFileSync(path.join(repo, 'binary.txt'), Buffer.from([0x61, 0x00, 0x62]))
  fs.writeFileSync(path.join(repo, 'invalid-utf8.txt'), Buffer.from([0x61, 0xff, 0x62]))
  fs.writeFileSync(path.join(repo, 'photo.png'), Buffer.from([0x89, 0x50, 0x4e, 0x47]))
  fs.writeFileSync(path.join(repo, 'bom.txt'), Buffer.concat([Buffer.from([0xef, 0xbb, 0xbf]), Buffer.from('bom text\n', 'utf8')]))
  fs.writeFileSync(
    path.join(repo, 'big.ts'),
    `export const big = '${'a'.repeat(WORKSPACE_LIMITS.maxFileBytes)}'\n`,
    'utf8',
  )
  fs.mkdirSync(path.join(repo, 'node_modules', 'pkg'), { recursive: true })
  fs.writeFileSync(path.join(repo, 'node_modules', 'pkg', 'index.js'), 'module.exports = 1\n', 'utf8')
  fs.mkdirSync(path.join(repo, '.relay'), { recursive: true })
  fs.writeFileSync(path.join(repo, '.relay', 'control-plane.json'), '{"token":"secret"}', 'utf8')

  const outsideDir = path.join(root, 'outside')
  fs.mkdirSync(outsideDir, { recursive: true })
  fs.writeFileSync(path.join(outsideDir, 'secret.ts'), 'export const secret = "outside"\n', 'utf8')
  fs.writeFileSync(path.join(root, 'outside.ts'), 'export const outside = true\n', 'utf8')
  const junctionPath = path.join(repo, 'escape-dir')
  let hasJunction = false
  try {
    fs.symlinkSync(outsideDir, junctionPath, process.platform === 'win32' ? 'junction' : 'dir')
    hasJunction = true
  } catch {
    hasJunction = false
  }

  const conversationId = await createConversation(app, [project.id])
  const base = `/api/v1/studio/conversations/${conversationId}/workspace`

  return {
    root,
    repo,
    outsideDir,
    hasJunction,
    app,
    services,
    project,
    foreignProject,
    conversationId,
    base,
  }
}

test('workspace tree lists real directories, hides protected entries, and rejects traversal and symlinks', async context => {
  const env = await setup(context)
  const { app, project, conversationId, base, hasJunction } = env

  const rootTree = await app.inject({
    method: 'GET',
    url: `${base}/tree${query({ projectId: project.id })}`,
  })
  assert.equal(rootTree.statusCode, 200, rootTree.body)
  const listing = rootTree.json().data
  assert.equal(listing.workspace.projectId, project.id)
  assert.equal(listing.workspace.projectCode, 'ORDERS')
  assert.equal(listing.workspace.rootKind, 'project_root')
  assert.equal(listing.workspace.rootLabel, 'orders')
  assert.equal(listing.path, '')
  assert.equal(listing.truncated, false)
  const names = listing.entries.map((entry: { name: string }) => entry.name)
  assert.ok(names.includes('src'))
  assert.ok(names.includes('README.md'))
  assert.ok(names.includes('notes.txt'))
  assert.ok(!names.includes('.git'))
  assert.ok(!names.includes('.relay'))
  assert.ok(!names.includes('.env'))
  if (hasJunction) assert.ok(!names.includes('escape-dir'))
  const srcEntry = listing.entries.find((entry: { name: string }) => entry.name === 'src')
  assert.equal(srcEntry.kind, 'directory')
  const readme = listing.entries.find((entry: { name: string }) => entry.name === 'README.md')
  assert.equal(readme.kind, 'file')
  assert.equal(readme.supported, true)
  const photo = listing.entries.find((entry: { name: string }) => entry.name === 'photo.png')
  assert.equal(photo.supported, false)
  // Directories sort before files.
  const firstFileIndex = listing.entries.findIndex((entry: { kind: string }) => entry.kind === 'file')
  const lastDirIndex = listing.entries.map((entry: { kind: string }) => entry.kind).lastIndexOf('directory')
  assert.ok(lastDirIndex < firstFileIndex)

  const nested = await app.inject({
    method: 'GET',
    url: `${base}/tree${query({ projectId: project.id, path: 'src' })}`,
  })
  assert.equal(nested.statusCode, 200, nested.body)
  const nestedNames = nested.json().data.entries.map((entry: { name: string }) => entry.name)
  assert.deepEqual(nestedNames, ['nested', 'app.ts'])

  const traversal = await app.inject({
    method: 'GET',
    url: `${base}/tree${query({ projectId: project.id, path: '../' })}`,
  })
  assert.equal(traversal.statusCode, 403, traversal.body)
  assert.equal(traversal.json().error.code, 'PATH_NOT_ALLOWED')
  assert.equal(traversal.json().error.details.reason, 'path_traversal')

  const absolute = await app.inject({
    method: 'GET',
    url: `${base}/tree${query({ projectId: project.id, path: env.repo })}`,
  })
  assert.equal(absolute.statusCode, 403, absolute.body)
  assert.equal(absolute.json().error.code, 'PATH_NOT_ALLOWED')

  const backslash = await app.inject({
    method: 'GET',
    url: `${base}/tree${query({ projectId: project.id, path: 'src\\nested' })}`,
  })
  assert.equal(backslash.statusCode, 403, backslash.body)

  const protectedDir = await app.inject({
    method: 'GET',
    url: `${base}/tree${query({ projectId: project.id, path: '.git' })}`,
  })
  assert.equal(protectedDir.statusCode, 403, protectedDir.body)
  assert.equal(protectedDir.json().error.details.reason, 'protected_path')

  if (hasJunction) {
    const escapedTree = await app.inject({
      method: 'GET',
      url: `${base}/tree${query({ projectId: project.id, path: 'escape-dir' })}`,
    })
    assert.equal(escapedTree.statusCode, 403, escapedTree.body)
    assert.equal(escapedTree.json().error.code, 'PATH_NOT_ALLOWED')

    const escapedRead = await readFileRequest(app, conversationId, project.id, 'escape-dir/secret.ts')
    assert.equal(escapedRead.statusCode, 403, escapedRead.body)
    assert.equal(escapedRead.json().error.code, 'PATH_NOT_ALLOWED')
  }
})

test('workspace API enforces conversation membership and project existence', async context => {
  const env = await setup(context)
  const { app, project, foreignProject, conversationId, base } = env

  const foreign = await app.inject({
    method: 'GET',
    url: `${base}/tree${query({ projectId: foreignProject.id })}`,
  })
  assert.equal(foreign.statusCode, 422, foreign.body)
  assert.equal(foreign.json().error.code, 'TARGET_SCOPE_MISMATCH')

  const foreignRead = await readFileRequest(app, conversationId, foreignProject.id, 'README.md')
  assert.equal(foreignRead.statusCode, 422, foreignRead.body)
  const foreignSave = await saveFileRequest(app, conversationId, {
    projectId: foreignProject.id,
    path: 'README.md',
    content: 'nope\n',
    expectedSha256: sha256('# Sample Repo\n'),
  })
  assert.equal(foreignSave.statusCode, 422, foreignSave.body)
  assert.equal(foreignSave.json().error.code, 'TARGET_SCOPE_MISMATCH')

  const missingProject = await app.inject({
    method: 'GET',
    url: `${base}/tree${query({ projectId: 'PRJ-MISSING' })}`,
  })
  assert.equal(missingProject.statusCode, 404, missingProject.body)
  assert.equal(missingProject.json().error.code, 'RESOURCE_NOT_FOUND')

  const missingConversation = await app.inject({
    method: 'GET',
    url: `/api/v1/studio/conversations/CNV-MISSING/workspace/tree${query({ projectId: project.id })}`,
  })
  assert.equal(missingConversation.statusCode, 404, missingConversation.body)

  const badQuery = await app.inject({
    method: 'GET',
    url: `${base}/tree${query({ projectId: project.id, extra: '1' })}`,
  })
  assert.equal(badQuery.statusCode, 400, badQuery.body)
  assert.equal(badQuery.json().error.code, 'VALIDATION_ERROR')
})

test('workspace file reads real UTF-8 files and rejects binary, unsupported, oversized, missing and escaped files', async context => {
  const env = await setup(context)
  const { app, project, conversationId, base, repo } = env

  const appFile = path.join(repo, 'src', 'app.ts')
  const raw = fs.readFileSync(appFile)
  const read = await readFileRequest(app, conversationId, project.id, 'src/app.ts')
  assert.equal(read.statusCode, 200, read.body)
  const data = read.json().data
  assert.equal(data.workspace.projectCode, 'ORDERS')
  assert.equal(data.path, 'src/app.ts')
  assert.equal(data.content, "export const app = 'orders'\n")
  assert.equal(data.sha256, sha256(raw))
  assert.equal(data.size, raw.length)
  assert.equal(data.bytes, raw.length)
  assert.equal(data.encoding, 'utf8')
  assert.equal(data.eol, 'lf')
  assert.ok(!Number.isNaN(Date.parse(data.modifiedAt)))

  const crlf = await app.inject({
    method: 'GET',
    url: `${base}/file${query({ projectId: project.id, path: 'notes.txt' })}`,
  })
  assert.equal(crlf.statusCode, 200, crlf.body)
  assert.equal(crlf.json().data.content, 'first line\nsecond line\n')

  const bomData = fs.readFileSync(path.join(repo, 'bom.txt'))
  const bom = await readFileRequest(app, conversationId, project.id, 'bom.txt')
  assert.equal(bom.statusCode, 200, bom.body)
  assert.equal(bom.json().data.content, '\uFEFFbom text\n')
  assert.equal(bom.json().data.sha256, sha256(bomData))

  const binary = await readFileRequest(app, conversationId, project.id, 'binary.txt')
  assert.equal(binary.statusCode, 415, binary.body)
  assert.equal(binary.json().error.code, 'VALIDATION_ERROR')
  assert.equal(binary.json().error.details.reason, 'binary_file')

  const invalidUtf8 = await readFileRequest(app, conversationId, project.id, 'invalid-utf8.txt')
  assert.equal(invalidUtf8.statusCode, 415, invalidUtf8.body)
  assert.equal(invalidUtf8.json().error.details.reason, 'binary_file')

  const png = await readFileRequest(app, conversationId, project.id, 'photo.png')
  assert.equal(png.statusCode, 415, png.body)
  assert.equal(png.json().error.details.reason, 'extension_not_allowed')

  const secretEnv = await readFileRequest(app, conversationId, project.id, '.env')
  assert.equal(secretEnv.statusCode, 415, secretEnv.body)
  assert.equal(secretEnv.json().error.details.reason, 'extension_not_allowed')

  const big = await readFileRequest(app, conversationId, project.id, 'big.ts')
  assert.equal(big.statusCode, 413, big.body)
  assert.equal(big.json().error.code, 'REQUEST_TOO_LARGE')
  assert.equal(big.json().error.details.reason, 'file_too_large')
  assert.equal(big.json().error.details.maxBytes, WORKSPACE_LIMITS.maxFileBytes)

  const missing = await readFileRequest(app, conversationId, project.id, 'src/missing.ts')
  assert.equal(missing.statusCode, 404, missing.body)
  assert.equal(missing.json().error.code, 'RESOURCE_NOT_FOUND')

  const traversal = await readFileRequest(app, conversationId, project.id, '../outside.ts')
  assert.equal(traversal.statusCode, 403, traversal.body)
  assert.equal(traversal.json().error.details.reason, 'path_traversal')

  const gitConfig = await readFileRequest(app, conversationId, project.id, '.git/config')
  assert.equal(gitConfig.statusCode, 403, gitConfig.body)
  assert.equal(gitConfig.json().error.details.reason, 'protected_path')

  const directoryAsFile = await readFileRequest(app, conversationId, project.id, 'src')
  assert.equal(directoryAsFile.statusCode, 400, directoryAsFile.body)
  assert.equal(directoryAsFile.json().error.code, 'VALIDATION_ERROR')
})

test('workspace search returns supported files only and never follows links or protected entries', async context => {
  const env = await setup(context)
  const { app, project, base, hasJunction } = env

  const util = await app.inject({
    method: 'GET',
    url: `${base}/search${query({ projectId: project.id, q: 'util' })}`,
  })
  assert.equal(util.statusCode, 200, util.body)
  const utilData = util.json().data
  assert.equal(utilData.workspace.projectCode, 'ORDERS')
  assert.deepEqual(utilData.items.map((item: { path: string }) => item.path), ['src/nested/util.ts'])

  const secret = await app.inject({
    method: 'GET',
    url: `${base}/search${query({ projectId: project.id, q: 'secret' })}`,
  })
  assert.equal(secret.statusCode, 200, secret.body)
  assert.deepEqual(secret.json().data.items, [])
  if (hasJunction) {
    assert.equal(secret.json().data.items.length, 0)
  }

  const envSearch = await app.inject({
    method: 'GET',
    url: `${base}/search${query({ projectId: project.id, q: '.env' })}`,
  })
  assert.equal(envSearch.statusCode, 200, envSearch.body)
  assert.deepEqual(envSearch.json().data.items, [])

  const limited = await app.inject({
    method: 'GET',
    url: `${base}/search${query({ projectId: project.id, q: '.', limit: 1 })}`,
  })
  assert.equal(limited.statusCode, 200, limited.body)
  assert.equal(limited.json().data.items.length, 1)
  assert.equal(limited.json().data.truncated, true)

  const emptyQuery = await app.inject({
    method: 'GET',
    url: `${base}/search${query({ projectId: project.id, q: '   ' })}`,
  })
  assert.equal(emptyQuery.statusCode, 400, emptyQuery.body)
})

test('workspace save requires explicit key, validates content, checks expectedSha256, writes atomically and is idempotent', async context => {
  const env = await setup(context)
  const { app, project, conversationId, repo, base } = env
  const appFile = path.join(repo, 'src', 'app.ts')
  const original = fs.readFileSync(appFile, 'utf8')
  const originalSha = sha256(Buffer.from(original, 'utf8'))
  if (process.platform !== 'win32') fs.chmodSync(appFile, 0o755)

  const missingKey = await app.inject({
    method: 'PUT',
    url: `${base}/file`,
    payload: { projectId: project.id, path: 'src/app.ts', content: 'x', expectedSha256: originalSha },
  })
  assert.equal(missingKey.statusCode, 400, missingKey.body)
  assert.equal(missingKey.json().error.code, 'VALIDATION_ERROR')

  const badExpected = await saveFileRequest(app, conversationId, {
    projectId: project.id,
    path: 'src/app.ts',
    content: 'x',
    expectedSha256: 'not-a-digest',
  })
  assert.equal(badExpected.statusCode, 400, badExpected.body)

  const stale = await saveFileRequest(app, conversationId, {
    projectId: project.id,
    path: 'src/app.ts',
    content: '// stale\n',
    expectedSha256: '0'.repeat(64),
  })
  assert.equal(stale.statusCode, 409, stale.body)
  assert.equal(stale.json().error.code, 'VERSION_CONFLICT')
  assert.equal(stale.json().error.details.reason, 'sha256_mismatch')
  assert.equal(stale.json().error.details.actualSha256, originalSha)
  assert.equal(fs.readFileSync(appFile, 'utf8'), original)

  const nextContent = "export const app = 'orders-v2'\n"
  const saveKey = key('save')
  const savePayload = {
    projectId: project.id,
    path: 'src/app.ts',
    content: nextContent,
    expectedSha256: originalSha,
  }
  const saved = await saveFileRequest(app, conversationId, savePayload, saveKey)
  assert.equal(saved.statusCode, 200, saved.body)
  const savedData = saved.json().data
  const nextSha = sha256(Buffer.from(nextContent, 'utf8'))
  assert.equal(savedData.sha256, nextSha)
  assert.equal(savedData.bytes, Buffer.byteLength(nextContent))
  assert.equal(savedData.path, 'src/app.ts')
  assert.equal(savedData.workspace.projectCode, 'ORDERS')
  assert.ok(!Number.isNaN(Date.parse(savedData.savedAt)))
  assert.equal(fs.readFileSync(appFile, 'utf8'), nextContent)
  assert.ok(!fs.readdirSync(path.dirname(appFile)).some((name) => name.includes('.relay-save-')))
  if (process.platform !== 'win32') {
    assert.equal(fs.statSync(appFile).mode & 0o777, 0o755)
  }

  // Same Idempotency-Key and payload replays the stored success.
  const replayed = await saveFileRequest(app, conversationId, savePayload, saveKey)
  assert.equal(replayed.statusCode, 200, replayed.body)
  assert.deepEqual(replayed.json().data, savedData)

  const reusedKey = await saveFileRequest(
    app,
    conversationId,
    { ...savePayload, content: 'different' },
    saveKey,
  )
  assert.equal(reusedKey.statusCode, 409, reusedKey.body)
  assert.equal(reusedKey.json().error.code, 'IDEMPOTENCY_KEY_REUSED')

  // The old digest is now stale.
  const conflict = await saveFileRequest(app, conversationId, {
    projectId: project.id,
    path: 'src/app.ts',
    content: '// overwrite\n',
    expectedSha256: originalSha,
  })
  assert.equal(conflict.statusCode, 409, conflict.body)
  assert.equal(conflict.json().error.code, 'VERSION_CONFLICT')
  assert.equal(conflict.json().error.details.actualSha256, nextSha)
  assert.equal(fs.readFileSync(appFile, 'utf8'), nextContent)

  // Read returns the new digest and content.
  const reread = await readFileRequest(app, conversationId, project.id, 'src/app.ts')
  assert.equal(reread.statusCode, 200, reread.body)
  assert.equal(reread.json().data.content, nextContent)
  assert.equal(reread.json().data.sha256, nextSha)

  // BOM file round-trips unchanged when saved with its current digest.
  const bomRead = await readFileRequest(app, conversationId, project.id, 'bom.txt')
  const bom = bomRead.json().data
  const bomSave = await saveFileRequest(app, conversationId, {
    projectId: project.id,
    path: 'bom.txt',
    content: bom.content,
    expectedSha256: bom.sha256,
  })
  assert.equal(bomSave.statusCode, 200, bomSave.body)
  assert.equal(bomSave.json().data.sha256, bom.sha256)
  assert.deepEqual(fs.readFileSync(path.join(repo, 'bom.txt')), Buffer.concat([
    Buffer.from([0xef, 0xbb, 0xbf]),
    Buffer.from('bom text\n', 'utf8'),
  ]))
})

test('workspace save rejects oversized, binary, unsupported, missing and escaped targets', async context => {
  const env = await setup(context)
  const { app, project, conversationId, repo, root, hasJunction } = env
  const outsideFile = path.join(root, 'outside.ts')
  const outsideBefore = fs.readFileSync(outsideFile, 'utf8')
  const readme = fs.readFileSync(path.join(repo, 'README.md'), 'utf8')
  const readmeSha = sha256(Buffer.from(readme, 'utf8'))

  const tooBig = await saveFileRequest(app, conversationId, {
    projectId: project.id,
    path: 'notes.txt',
    content: 'a'.repeat(WORKSPACE_LIMITS.maxFileBytes + 1),
    expectedSha256: sha256(fs.readFileSync(path.join(repo, 'notes.txt'))),
  })
  assert.equal(tooBig.statusCode, 413, tooBig.body)
  assert.equal(tooBig.json().error.code, 'REQUEST_TOO_LARGE')
  assert.equal(tooBig.json().error.details.reason, 'file_too_large')

  const nul = await saveFileRequest(app, conversationId, {
    projectId: project.id,
    path: 'notes.txt',
    content: 'text\u0000more',
    expectedSha256: sha256(fs.readFileSync(path.join(repo, 'notes.txt'))),
  })
  assert.equal(nul.statusCode, 415, nul.body)
  assert.equal(nul.json().error.details.reason, 'binary_file')

  const envFile = await saveFileRequest(app, conversationId, {
    projectId: project.id,
    path: '.env',
    content: 'X=1\n',
    expectedSha256: '0'.repeat(64),
  })
  assert.equal(envFile.statusCode, 415, envFile.body)
  assert.equal(envFile.json().error.details.reason, 'extension_not_allowed')

  const png = await saveFileRequest(app, conversationId, {
    projectId: project.id,
    path: 'photo.png',
    content: 'not really a png',
    expectedSha256: '0'.repeat(64),
  })
  assert.equal(png.statusCode, 415, png.body)
  assert.equal(png.json().error.details.reason, 'extension_not_allowed')

  const traversal = await saveFileRequest(app, conversationId, {
    projectId: project.id,
    path: '../outside.ts',
    content: 'pwned\n',
    expectedSha256: sha256(Buffer.from(outsideBefore, 'utf8')),
  })
  assert.equal(traversal.statusCode, 403, traversal.body)
  assert.equal(traversal.json().error.details.reason, 'path_traversal')
  assert.equal(fs.readFileSync(outsideFile, 'utf8'), outsideBefore)

  const gitTarget = await saveFileRequest(app, conversationId, {
    projectId: project.id,
    path: '.git/config',
    content: '[core]\n',
    expectedSha256: '0'.repeat(64),
  })
  assert.equal(gitTarget.statusCode, 403, gitTarget.body)
  assert.equal(gitTarget.json().error.details.reason, 'protected_path')

  const missing = await saveFileRequest(app, conversationId, {
    projectId: project.id,
    path: 'src/new-file.ts',
    content: 'export {}\n',
    expectedSha256: '0'.repeat(64),
  })
  assert.equal(missing.statusCode, 404, missing.body)
  assert.equal(missing.json().error.code, 'RESOURCE_NOT_FOUND')

  if (hasJunction) {
    const secretPath = path.join(env.outsideDir, 'secret.ts')
    const secretBefore = fs.readFileSync(secretPath, 'utf8')
    const escaped = await saveFileRequest(app, conversationId, {
      projectId: project.id,
      path: 'escape-dir/secret.ts',
      content: 'pwned\n',
      expectedSha256: sha256(Buffer.from(secretBefore, 'utf8')),
    })
    assert.equal(escaped.statusCode, 403, escaped.body)
    assert.equal(escaped.json().error.code, 'PATH_NOT_ALLOWED')
    assert.equal(fs.readFileSync(secretPath, 'utf8'), secretBefore)
  }

  const noop = await saveFileRequest(app, conversationId, {
    projectId: project.id,
    path: 'README.md',
    content: readme,
    expectedSha256: readmeSha,
  })
  assert.equal(noop.statusCode, 200, noop.body)
})

test('workspace save serializes concurrent writes and respects the shared project write lock', async context => {
  const env = await setup(context)
  const { app, project, conversationId, repo, services } = env
  const appFile = path.join(repo, 'src', 'app.ts')
  const originalSha = sha256(fs.readFileSync(appFile))
  const [first, second] = await Promise.all([
    saveFileRequest(app, conversationId, {
      projectId: project.id,
      path: 'src/app.ts',
      content: "export const app = 'first'\n",
      expectedSha256: originalSha,
    }),
    saveFileRequest(app, conversationId, {
      projectId: project.id,
      path: 'src/app.ts',
      content: "export const app = 'second'\n",
      expectedSha256: originalSha,
    }),
  ])
  const statuses = [first.statusCode, second.statusCode].sort((a, b) => a - b)
  assert.deepEqual(statuses, [200, 409], `${first.body}\n${second.body}`)
  const loser = first.statusCode === 409 ? first : second
  assert.equal(loser.json().error.code, 'VERSION_CONFLICT')
  const winnerContent = first.statusCode === 200 ? "export const app = 'first'\n" : "export const app = 'second'\n"
  assert.equal(fs.readFileSync(appFile, 'utf8'), winnerContent)
  assert.ok(!fs.readdirSync(path.dirname(appFile)).some((name) => name.includes('.relay-save-')))

  // A lock held by an agent/other writer blocks editor saves.
  const locks = new StudioLockService(services.db)
  const currentSha = sha256(fs.readFileSync(appFile))
  locks.acquire({
    projectId: project.id,
    conversationId,
    holderKind: 'agent',
    holderId: 'attempt-lock-1',
    leaseMs: 60_000,
  })
  const blocked = await saveFileRequest(app, conversationId, {
    projectId: project.id,
    path: 'src/app.ts',
    content: "export const app = 'blocked'\n",
    expectedSha256: currentSha,
  })
  assert.equal(blocked.statusCode, 409, blocked.body)
  assert.equal(blocked.json().error.code, 'WRITER_LOCK_CONFLICT')
  assert.equal(fs.readFileSync(appFile, 'utf8'), winnerContent)
  locks.release(project.id, 'attempt-lock-1')

  const unblocked = await saveFileRequest(app, conversationId, {
    projectId: project.id,
    path: 'src/app.ts',
    content: "export const app = 'after-lock'\n",
    expectedSha256: currentSha,
  })
  assert.equal(unblocked.statusCode, 200, unblocked.body)
  assert.equal(fs.readFileSync(appFile, 'utf8'), "export const app = 'after-lock'\n")
})

test('workspace save is refused when the conversation is read-only or archived, while reads keep working', async context => {
  const env = await setup(context)
  const { app, project, conversationId, services } = env
  const currentSha = sha256(fs.readFileSync(path.join(env.repo, 'src', 'app.ts')))
  services.db
    .prepare("UPDATE work_conversations SET state = 'archived' WHERE id = ?")
    .run(conversationId)

  const archivedSave = await saveFileRequest(app, conversationId, {
    projectId: project.id,
    path: 'src/app.ts',
    content: "export const app = 'archived'\n",
    expectedSha256: currentSha,
  })
  assert.equal(archivedSave.statusCode, 409, archivedSave.body)
  assert.equal(archivedSave.json().error.code, 'CONVERSATION_READ_ONLY')

  const read = await readFileRequest(app, conversationId, project.id, 'src/app.ts')
  assert.equal(read.statusCode, 200, read.body)
  assert.equal(read.json().data.sha256, currentSha)
})
