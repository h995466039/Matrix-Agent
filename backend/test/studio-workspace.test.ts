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

async function createEntryRequest(
  app: TestApp,
  conversationId: string,
  payload: Record<string, unknown>,
  idempotencyKey: string = key('create-entry'),
) {
  return app.inject({
    method: 'POST',
    url: `/api/v1/studio/conversations/${conversationId}/workspace/entries`,
    headers: { 'idempotency-key': idempotencyKey },
    payload,
  })
}

async function renameEntryRequest(
  app: TestApp,
  conversationId: string,
  payload: Record<string, unknown>,
  idempotencyKey: string = key('rename-entry'),
) {
  return app.inject({
    method: 'PATCH',
    url: `/api/v1/studio/conversations/${conversationId}/workspace/entries`,
    headers: { 'idempotency-key': idempotencyKey },
    payload,
  })
}

async function deleteEntryRequest(
  app: TestApp,
  conversationId: string,
  payload: Record<string, unknown>,
  idempotencyKey: string = key('delete-entry'),
) {
  return app.inject({
    method: 'DELETE',
    url: `/api/v1/studio/conversations/${conversationId}/workspace/entries`,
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

test('workspace CSV and TSV files support UTF-8 read, search and save with conflict, lock and safety guards', async context => {
  const env = await setup(context)
  const { app, project, conversationId, repo, base, services, hasJunction, outsideDir } = env
  const dataDir = path.join(repo, 'data')
  fs.mkdirSync(dataDir, { recursive: true })
  const csvPath = 'data/orders.csv'
  const tsvPath = 'data/metrics.tsv'
  const csvContent = 'id,name,note\r\n1,"Smith, Alice","said ""hi"""\r\n2,测试,\r\n'
  const tsvContent = '指标\t值\n延迟\t42ms\n'
  fs.writeFileSync(path.join(repo, csvPath), csvContent, 'utf8')
  fs.writeFileSync(path.join(repo, tsvPath), tsvContent, 'utf8')

  const dataTree = await app.inject({
    method: 'GET',
    url: `${base}/tree${query({ projectId: project.id, path: 'data' })}`,
  })
  assert.equal(dataTree.statusCode, 200, dataTree.body)
  const dataEntries = dataTree.json().data.entries as Array<{
    path: string
    kind: string
    supported?: boolean
  }>
  assert.equal(dataEntries.find(entry => entry.path === csvPath)?.supported, true)
  assert.equal(dataEntries.find(entry => entry.path === tsvPath)?.supported, true)

  for (const [needle, expectedPath] of [['orders.csv', csvPath], ['metrics', tsvPath]] as const) {
    const search = await app.inject({
      method: 'GET',
      url: `${base}/search${query({ projectId: project.id, q: needle })}`,
    })
    assert.equal(search.statusCode, 200, search.body)
    assert.ok(
      search.json().data.items.some((item: { path: string }) => item.path === expectedPath),
      search.body,
    )
  }

  const csvRead = await readFileRequest(app, conversationId, project.id, csvPath)
  assert.equal(csvRead.statusCode, 200, csvRead.body)
  const csvData = csvRead.json().data
  assert.equal(csvData.content, csvContent)
  assert.equal(csvData.encoding, 'utf8')
  assert.equal(csvData.eol, 'crlf')
  assert.equal(csvData.sha256, sha256(Buffer.from(csvContent, 'utf8')))

  const tsvRead = await readFileRequest(app, conversationId, project.id, tsvPath)
  assert.equal(tsvRead.statusCode, 200, tsvRead.body)
  const tsvData = tsvRead.json().data
  assert.equal(tsvData.content, tsvContent)
  assert.equal(tsvData.encoding, 'utf8')
  assert.equal(tsvData.eol, 'lf')

  const csvNext = 'id,name,note\r\n1,"Smith, Alice","said ""hi"""\r\n2,测试,更新\r\n3,新行,"含,逗号"\r\n'
  const csvSaved = await saveFileRequest(app, conversationId, {
    projectId: project.id,
    path: csvPath,
    content: csvNext,
    expectedSha256: csvData.sha256,
  })
  assert.equal(csvSaved.statusCode, 200, csvSaved.body)
  const csvNextSha = sha256(Buffer.from(csvNext, 'utf8'))
  assert.equal(csvSaved.json().data.sha256, csvNextSha)
  assert.equal(fs.readFileSync(path.join(repo, csvPath), 'utf8'), csvNext)
  assert.ok(!fs.readdirSync(dataDir).some(name => name.includes('.relay-save-')))

  const csvConflict = await saveFileRequest(app, conversationId, {
    projectId: project.id,
    path: csvPath,
    content: 'id\r\nstale\r\n',
    expectedSha256: csvData.sha256,
  })
  assert.equal(csvConflict.statusCode, 409, csvConflict.body)
  assert.equal(csvConflict.json().error.code, 'VERSION_CONFLICT')
  assert.equal(csvConflict.json().error.details.reason, 'sha256_mismatch')
  assert.equal(csvConflict.json().error.details.actualSha256, csvNextSha)
  assert.equal(fs.readFileSync(path.join(repo, csvPath), 'utf8'), csvNext)

  const tsvNext = '指标\t值\r\n延迟\t15ms\r\n错误率\t0.5%\r\n'
  const tsvSaved = await saveFileRequest(app, conversationId, {
    projectId: project.id,
    path: tsvPath,
    content: tsvNext,
    expectedSha256: tsvData.sha256,
  })
  assert.equal(tsvSaved.statusCode, 200, tsvSaved.body)
  const tsvNextSha = sha256(Buffer.from(tsvNext, 'utf8'))
  assert.equal(tsvSaved.json().data.sha256, tsvNextSha)
  assert.equal(fs.readFileSync(path.join(repo, tsvPath), 'utf8'), tsvNext)

  const tsvConflict = await saveFileRequest(app, conversationId, {
    projectId: project.id,
    path: tsvPath,
    content: '指标\nstale\n',
    expectedSha256: tsvData.sha256,
  })
  assert.equal(tsvConflict.statusCode, 409, tsvConflict.body)
  assert.equal(tsvConflict.json().error.code, 'VERSION_CONFLICT')
  assert.equal(tsvConflict.json().error.details.reason, 'sha256_mismatch')
  assert.equal(fs.readFileSync(path.join(repo, tsvPath), 'utf8'), tsvNext)

  const locks = new StudioLockService(services.db)
  locks.acquire({
    projectId: project.id,
    conversationId,
    holderKind: 'agent',
    holderId: 'csv-tsv-lock-1',
    leaseMs: 60_000,
  })
  const lockedSave = await saveFileRequest(app, conversationId, {
    projectId: project.id,
    path: csvPath,
    content: 'id\r\nlocked\r\n',
    expectedSha256: csvNextSha,
  })
  assert.equal(lockedSave.statusCode, 409, lockedSave.body)
  assert.equal(lockedSave.json().error.code, 'WRITER_LOCK_CONFLICT')
  assert.equal(fs.readFileSync(path.join(repo, csvPath), 'utf8'), csvNext)
  locks.release(project.id, 'csv-tsv-lock-1')

  fs.writeFileSync(path.join(repo, 'data', 'binary.csv'), Buffer.from([0x61, 0x00, 0x62]))
  fs.writeFileSync(path.join(repo, 'data', 'invalid.tsv'), Buffer.from([0x61, 0xff, 0x62]))
  fs.writeFileSync(path.join(repo, '.env.csv'), 'TOKEN=secret\n', 'utf8')
  const binaryCsv = await readFileRequest(app, conversationId, project.id, 'data/binary.csv')
  assert.equal(binaryCsv.statusCode, 415, binaryCsv.body)
  assert.equal(binaryCsv.json().error.details.reason, 'binary_file')
  const invalidTsv = await readFileRequest(app, conversationId, project.id, 'data/invalid.tsv')
  assert.equal(invalidTsv.statusCode, 415, invalidTsv.body)
  assert.equal(invalidTsv.json().error.details.reason, 'binary_file')

  const nulSave = await saveFileRequest(app, conversationId, {
    projectId: project.id,
    path: csvPath,
    content: 'a\u0000b',
    expectedSha256: csvNextSha,
  })
  assert.equal(nulSave.statusCode, 415, nulSave.body)
  assert.equal(nulSave.json().error.details.reason, 'binary_file')

  const tooBig = await saveFileRequest(app, conversationId, {
    projectId: project.id,
    path: tsvPath,
    content: 'a'.repeat(WORKSPACE_LIMITS.maxFileBytes + 1),
    expectedSha256: tsvNextSha,
  })
  assert.equal(tooBig.statusCode, 413, tooBig.body)
  assert.equal(tooBig.json().error.code, 'REQUEST_TOO_LARGE')
  assert.equal(tooBig.json().error.details.reason, 'file_too_large')

  const traversalRead = await readFileRequest(app, conversationId, project.id, '../outside.csv')
  assert.equal(traversalRead.statusCode, 403, traversalRead.body)
  assert.equal(traversalRead.json().error.details.reason, 'path_traversal')
  const traversalSave = await saveFileRequest(app, conversationId, {
    projectId: project.id,
    path: '../outside.csv',
    content: 'x\n',
    expectedSha256: '0'.repeat(64),
  })
  assert.equal(traversalSave.statusCode, 403, traversalSave.body)
  assert.equal(traversalSave.json().error.details.reason, 'path_traversal')

  const protectedCsv = await readFileRequest(app, conversationId, project.id, '.git/orders.csv')
  assert.equal(protectedCsv.statusCode, 403, protectedCsv.body)
  assert.equal(protectedCsv.json().error.details.reason, 'protected_path')
  const sensitiveCsv = await readFileRequest(app, conversationId, project.id, '.env.csv')
  assert.equal(sensitiveCsv.statusCode, 415, sensitiveCsv.body)
  assert.equal(sensitiveCsv.json().error.details.reason, 'extension_not_allowed')

  if (hasJunction) {
    const outsideCsv = path.join(outsideDir, 'outside.csv')
    fs.writeFileSync(outsideCsv, 'id\noutside\n', 'utf8')
    const escapedRead = await readFileRequest(app, conversationId, project.id, 'escape-dir/outside.csv')
    assert.equal(escapedRead.statusCode, 403, escapedRead.body)
    assert.equal(escapedRead.json().error.code, 'PATH_NOT_ALLOWED')
    const escapedSave = await saveFileRequest(app, conversationId, {
      projectId: project.id,
      path: 'escape-dir/outside.csv',
      content: 'pwned\n',
      expectedSha256: sha256(fs.readFileSync(outsideCsv)),
    })
    assert.equal(escapedSave.statusCode, 403, escapedSave.body)
    assert.equal(escapedSave.json().error.code, 'PATH_NOT_ALLOWED')
    assert.equal(fs.readFileSync(outsideCsv, 'utf8'), 'id\noutside\n')
  }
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

test('workspace entries create, rename and delete files and directories with explicit methods, idempotency and conflict protection', async context => {
  const env = await setup(context)
  const { app, project, conversationId, repo, base } = env

  const missingKey = await app.inject({
    method: 'POST',
    url: `${base}/entries`,
    payload: { projectId: project.id, path: 'src/no-key.ts', kind: 'file', content: '' },
  })
  assert.equal(missingKey.statusCode, 400, missingKey.body)
  assert.equal(missingKey.json().error.code, 'VALIDATION_ERROR')

  const missingRenameKey = await app.inject({
    method: 'PATCH',
    url: `${base}/entries`,
    payload: { projectId: project.id, path: 'src/app.ts', newPath: 'src/app2.ts' },
  })
  assert.equal(missingRenameKey.statusCode, 400, missingRenameKey.body)
  assert.equal(missingRenameKey.json().error.code, 'VALIDATION_ERROR')

  const missingDeleteKey = await app.inject({
    method: 'DELETE',
    url: `${base}/entries`,
    payload: { projectId: project.id, path: 'notes.txt' },
  })
  assert.equal(missingDeleteKey.statusCode, 400, missingDeleteKey.body)
  assert.equal(missingDeleteKey.json().error.code, 'VALIDATION_ERROR')
  assert.ok(fs.existsSync(path.join(repo, 'src', 'app.ts')))
  assert.ok(fs.existsSync(path.join(repo, 'notes.txt')))

  const createKey = key('create')
  const createPayload = {
    projectId: project.id,
    path: 'src/new-file.ts',
    kind: 'file',
    content: 'export const value = 1\n',
  }
  const created = await createEntryRequest(app, conversationId, createPayload, createKey)
  assert.equal(created.statusCode, 201, created.body)
  const createdData = created.json().data
  const createdBytes = Buffer.from(createPayload.content, 'utf8')
  assert.equal(createdData.path, 'src/new-file.ts')
  assert.equal(createdData.kind, 'file')
  assert.equal(createdData.sha256, sha256(createdBytes))
  assert.equal(createdData.size, createdBytes.length)
  assert.equal(createdData.workspace.projectCode, 'ORDERS')
  assert.equal(fs.readFileSync(path.join(repo, 'src', 'new-file.ts'), 'utf8'), createPayload.content)

  // Same key and payload replays the stored 201 response without writing twice.
  const replayedCreate = await createEntryRequest(app, conversationId, createPayload, createKey)
  assert.equal(replayedCreate.statusCode, 201, replayedCreate.body)
  assert.deepEqual(replayedCreate.json().data, createdData)

  const reusedCreateKey = await createEntryRequest(
    app,
    conversationId,
    { ...createPayload, content: 'export const value = 2\n' },
    createKey,
  )
  assert.equal(reusedCreateKey.statusCode, 409, reusedCreateKey.body)
  assert.equal(reusedCreateKey.json().error.code, 'IDEMPOTENCY_KEY_REUSED')

  const duplicateCreate = await createEntryRequest(app, conversationId, createPayload)
  assert.equal(duplicateCreate.statusCode, 409, duplicateCreate.body)
  assert.equal(duplicateCreate.json().error.code, 'VERSION_CONFLICT')
  assert.equal(duplicateCreate.json().error.details.reason, 'target_exists')
  assert.equal(fs.readFileSync(path.join(repo, 'src', 'new-file.ts'), 'utf8'), createPayload.content)

  const missingParent = await createEntryRequest(app, conversationId, {
    projectId: project.id,
    path: 'missing-dir/new.ts',
    kind: 'file',
    content: '',
  })
  assert.equal(missingParent.statusCode, 404, missingParent.body)

  const createDir = await createEntryRequest(app, conversationId, {
    projectId: project.id,
    path: 'src/newdir',
    kind: 'directory',
  })
  assert.equal(createDir.statusCode, 201, createDir.body)
  assert.equal(createDir.json().data.kind, 'directory')
  assert.equal(createDir.json().data.sha256, null)
  assert.ok(fs.statSync(path.join(repo, 'src', 'newdir')).isDirectory())

  const dirWithContent = await createEntryRequest(app, conversationId, {
    projectId: project.id,
    path: 'src/newdir2',
    kind: 'directory',
    content: 'nope',
  })
  assert.equal(dirWithContent.statusCode, 400, dirWithContent.body)
  assert.ok(!fs.existsSync(path.join(repo, 'src', 'newdir2')))

  const nestedFile = await createEntryRequest(app, conversationId, {
    projectId: project.id,
    path: 'src/newdir/inner.ts',
    kind: 'file',
    content: 'export const inner = 1\n',
  })
  assert.equal(nestedFile.statusCode, 201, nestedFile.body)

  const createTraversal = await createEntryRequest(app, conversationId, {
    projectId: project.id,
    path: '../escape.ts',
    kind: 'file',
    content: 'nope',
  })
  assert.equal(createTraversal.statusCode, 403, createTraversal.body)
  assert.equal(createTraversal.json().error.details.reason, 'path_traversal')

  for (const protectedPath of ['.git/hooks/pre-commit.ts', '.relay/control.ts', '.env', '.npmrc', 'id_rsa', '.ssh/config.ts']) {
    const createdProtected = await createEntryRequest(app, conversationId, {
      projectId: project.id,
      path: protectedPath,
      kind: 'file',
      content: 'nope\n',
    })
    assert.ok(
      createdProtected.statusCode === 403 || createdProtected.statusCode === 415,
      `${protectedPath}: ${createdProtected.body}`,
    )
    if (protectedPath === '.env') {
      assert.equal(fs.readFileSync(path.join(repo, '.env'), 'utf8'), 'ORDERS_TOKEN=do-not-expose\n')
    } else {
      assert.ok(!fs.existsSync(path.join(repo, protectedPath)), protectedPath)
    }
  }

  for (const protectedDir of ['.git', '.relay', '.ssh', '.env', '.gnupg']) {
    const createdProtectedDir = await createEntryRequest(app, conversationId, {
      projectId: project.id,
      path: protectedDir,
      kind: 'directory',
    })
    assert.equal(createdProtectedDir.statusCode, 403, `${protectedDir}: ${createdProtectedDir.body}`)
    assert.equal(createdProtectedDir.json().error.details.reason, 'protected_path')
  }

  const nulFile = await createEntryRequest(app, conversationId, {
    projectId: project.id,
    path: 'src/nul.ts',
    kind: 'file',
    content: 'a\u0000b',
  })
  assert.equal(nulFile.statusCode, 415, nulFile.body)
  assert.ok(!fs.existsSync(path.join(repo, 'src', 'nul.ts')))

  const oversized = await createEntryRequest(app, conversationId, {
    projectId: project.id,
    path: 'src/oversized.ts',
    kind: 'file',
    content: 'a'.repeat(WORKSPACE_LIMITS.maxFileBytes + 1),
  })
  assert.equal(oversized.statusCode, 413, oversized.body)
  assert.ok(!fs.existsSync(path.join(repo, 'src', 'oversized.ts')))

  // Rename a file: requires the helper digest to match when supplied and never clobbers targets.
  const wrongRenameSha = await renameEntryRequest(app, conversationId, {
    projectId: project.id,
    path: 'src/new-file.ts',
    newPath: 'src/renamed.ts',
    expectedSha256: '0'.repeat(64),
  })
  assert.equal(wrongRenameSha.statusCode, 409, wrongRenameSha.body)
  assert.equal(wrongRenameSha.json().error.code, 'VERSION_CONFLICT')
  assert.equal(wrongRenameSha.json().error.details.reason, 'sha256_mismatch')
  assert.ok(fs.existsSync(path.join(repo, 'src', 'new-file.ts')))
  assert.ok(!fs.existsSync(path.join(repo, 'src', 'renamed.ts')))

  const renameKey = key('rename')
  const renamePayload = {
    projectId: project.id,
    path: 'src/new-file.ts',
    newPath: 'src/renamed.ts',
    expectedSha256: createdData.sha256,
  }
  const renamed = await renameEntryRequest(app, conversationId, renamePayload, renameKey)
  assert.equal(renamed.statusCode, 200, renamed.body)
  const renamedData = renamed.json().data
  assert.equal(renamedData.path, 'src/renamed.ts')
  assert.equal(renamedData.previousPath, 'src/new-file.ts')
  assert.equal(renamedData.kind, 'file')
  assert.equal(renamedData.sha256, createdData.sha256)
  assert.ok(!fs.existsSync(path.join(repo, 'src', 'new-file.ts')))
  assert.equal(fs.readFileSync(path.join(repo, 'src', 'renamed.ts'), 'utf8'), createPayload.content)

  const replayedRename = await renameEntryRequest(app, conversationId, renamePayload, renameKey)
  assert.equal(replayedRename.statusCode, 200, replayedRename.body)
  assert.deepEqual(replayedRename.json().data, renamedData)

  const renameOntoExisting = await renameEntryRequest(app, conversationId, {
    projectId: project.id,
    path: 'src/renamed.ts',
    newPath: 'src/app.ts',
    expectedSha256: createdData.sha256,
  })
  assert.equal(renameOntoExisting.statusCode, 409, renameOntoExisting.body)
  assert.equal(renameOntoExisting.json().error.details.reason, 'target_exists')
  assert.equal(fs.readFileSync(path.join(repo, 'src', 'app.ts'), 'utf8'), "export const app = 'orders'\n")

  const renameSensitiveTarget = await renameEntryRequest(app, conversationId, {
    projectId: project.id,
    path: 'src/renamed.ts',
    newPath: 'src/.env',
  })
  assert.equal(renameSensitiveTarget.statusCode, 403, renameSensitiveTarget.body)
  assert.ok(fs.existsSync(path.join(repo, 'src', 'renamed.ts')))

  const renameSamePath = await renameEntryRequest(app, conversationId, {
    projectId: project.id,
    path: 'src/renamed.ts',
    newPath: 'src/renamed.ts',
  })
  assert.equal(renameSamePath.statusCode, 400, renameSamePath.body)

  // Rename a directory (including its children), and refuse moving it into itself.
  const renameDirKey = key('rename-dir')
  const renameDirPayload = {
    projectId: project.id,
    path: 'src/newdir',
    newPath: 'src/renamed-dir',
  }
  const renamedDir = await renameEntryRequest(app, conversationId, renameDirPayload, renameDirKey)
  assert.equal(renamedDir.statusCode, 200, renamedDir.body)
  assert.equal(renamedDir.json().data.kind, 'directory')
  assert.ok(fs.statSync(path.join(repo, 'src', 'renamed-dir')).isDirectory())
  assert.equal(
    fs.readFileSync(path.join(repo, 'src', 'renamed-dir', 'inner.ts'), 'utf8'),
    'export const inner = 1\n',
  )
  const replayedDir = await renameEntryRequest(app, conversationId, renameDirPayload, renameDirKey)
  assert.equal(replayedDir.statusCode, 200, replayedDir.body)
  assert.deepEqual(replayedDir.json().data, renamedDir.json().data)

  const renameIntoChild = await renameEntryRequest(app, conversationId, {
    projectId: project.id,
    path: 'src/renamed-dir',
    newPath: 'src/renamed-dir/child',
  })
  assert.equal(renameIntoChild.statusCode, 400, renameIntoChild.body)
  assert.ok(fs.existsSync(path.join(repo, 'src', 'renamed-dir', 'inner.ts')))

  // Delete a file: mismatch is rejected, matching digest succeeds and replays by key.
  const deleteMismatch = await deleteEntryRequest(app, conversationId, {
    projectId: project.id,
    path: 'src/renamed.ts',
    expectedSha256: '0'.repeat(64),
  })
  assert.equal(deleteMismatch.statusCode, 409, deleteMismatch.body)
  assert.equal(deleteMismatch.json().error.code, 'VERSION_CONFLICT')
  assert.ok(fs.existsSync(path.join(repo, 'src', 'renamed.ts')))

  const deleteKey = key('delete')
  const deletePayload = {
    projectId: project.id,
    path: 'src/renamed.ts',
    expectedSha256: createdData.sha256,
  }
  const deleted = await deleteEntryRequest(app, conversationId, deletePayload, deleteKey)
  assert.equal(deleted.statusCode, 200, deleted.body)
  const deletedData = deleted.json().data
  assert.equal(deletedData.deleted, true)
  assert.equal(deletedData.kind, 'file')
  assert.equal(deletedData.path, 'src/renamed.ts')
  assert.ok(!fs.existsSync(path.join(repo, 'src', 'renamed.ts')))
  assert.ok(!fs.readdirSync(path.join(repo, 'src')).some((name) => name.includes('.relay-delete-')))

  const replayedDelete = await deleteEntryRequest(app, conversationId, deletePayload, deleteKey)
  assert.equal(replayedDelete.statusCode, 200, replayedDelete.body)
  assert.deepEqual(replayedDelete.json().data, deletedData)

  const deleteAgain = await deleteEntryRequest(app, conversationId, deletePayload)
  assert.equal(deleteAgain.statusCode, 404, deleteAgain.body)

  // Unsupported but non-sensitive files (e.g. images) can be removed from the tree.
  const deletePng = await deleteEntryRequest(app, conversationId, {
    projectId: project.id,
    path: 'photo.png',
  })
  assert.equal(deletePng.statusCode, 200, deletePng.body)
  assert.ok(!fs.existsSync(path.join(repo, 'photo.png')))

  // A non-empty directory is never removed unless recursive deletion is explicit.
  const deleteNonEmpty = await deleteEntryRequest(app, conversationId, {
    projectId: project.id,
    path: 'src/renamed-dir',
  })
  assert.equal(deleteNonEmpty.statusCode, 409, deleteNonEmpty.body)
  assert.equal(deleteNonEmpty.json().error.code, 'VERSION_CONFLICT')
  assert.equal(deleteNonEmpty.json().error.details.reason, 'directory_not_empty')
  assert.equal(deleteNonEmpty.json().error.details.fileCount, 1)
  assert.equal(
    fs.readFileSync(path.join(repo, 'src', 'renamed-dir', 'inner.ts'), 'utf8'),
    'export const inner = 1\n',
  )

  const deleteRecursiveKey = key('delete-recursive')
  const deleteRecursivePayload = {
    projectId: project.id,
    path: 'src/renamed-dir',
    recursive: true,
  }
  const deletedDir = await deleteEntryRequest(app, conversationId, deleteRecursivePayload, deleteRecursiveKey)
  assert.equal(deletedDir.statusCode, 200, deletedDir.body)
  const deletedDirData = deletedDir.json().data
  assert.equal(deletedDirData.kind, 'directory')
  assert.equal(deletedDirData.deletedFiles, 1)
  assert.equal(deletedDirData.deletedDirectories, 1)
  assert.ok(!fs.existsSync(path.join(repo, 'src', 'renamed-dir')))
  assert.ok(!fs.readdirSync(path.join(repo, 'src')).some((name) => name.includes('.relay-delete-')))
  const replayedDeleteDir = await deleteEntryRequest(
    app,
    conversationId,
    deleteRecursivePayload,
    deleteRecursiveKey,
  )
  assert.equal(replayedDeleteDir.statusCode, 200, replayedDeleteDir.body)
  assert.deepEqual(replayedDeleteDir.json().data, deletedDirData)

  const deleteEmptyDirCreate = await createEntryRequest(app, conversationId, {
    projectId: project.id,
    path: 'src/empty-dir',
    kind: 'directory',
  })
  assert.equal(deleteEmptyDirCreate.statusCode, 201, deleteEmptyDirCreate.body)
  const deleteEmptyDir = await deleteEntryRequest(app, conversationId, {
    projectId: project.id,
    path: 'src/empty-dir',
  })
  assert.equal(deleteEmptyDir.statusCode, 200, deleteEmptyDir.body)
  assert.equal(deleteEmptyDir.json().data.deletedFiles, 0)
  assert.ok(!fs.existsSync(path.join(repo, 'src', 'empty-dir')))

  // A directory containing a protected/sensitive entry is refused as a whole.
  const guardedDir = path.join(repo, 'guarded-dir')
  fs.mkdirSync(guardedDir)
  fs.writeFileSync(path.join(guardedDir, 'keep.txt'), 'keep\n', 'utf8')
  fs.writeFileSync(path.join(guardedDir, '.env'), 'SECRET=keep\n', 'utf8')
  const deleteGuarded = await deleteEntryRequest(app, conversationId, {
    projectId: project.id,
    path: 'guarded-dir',
    recursive: true,
  })
  assert.equal(deleteGuarded.statusCode, 403, deleteGuarded.body)
  assert.equal(deleteGuarded.json().error.details.reason, 'protected_path')
  assert.ok(fs.existsSync(path.join(guardedDir, 'keep.txt')))
  assert.ok(fs.existsSync(path.join(guardedDir, '.env')))

  const refreshAfter = await app.inject({
    method: 'GET',
    url: `${base}/tree${query({ projectId: project.id, path: 'src' })}`,
  })
  assert.equal(refreshAfter.statusCode, 200, refreshAfter.body)
  const refreshedPaths = refreshAfter.json().data.entries.map((entry: { path: string }) => entry.path)
  assert.ok(refreshedPaths.includes('src/nested'))
  assert.ok(!refreshedPaths.includes('src/new-file.ts'))
  assert.ok(!refreshedPaths.includes('src/renamed.ts'))
  assert.ok(!refreshedPaths.includes('src/renamed-dir'))
  assert.ok(!refreshedPaths.includes('src/empty-dir'))
})

test('workspace entry mutations enforce scope, read-only conversations, write locks, protected paths and symlink safety', async context => {
  const env = await setup(context)
  const { app, project, foreignProject, conversationId, repo, base, services, hasJunction } = env

  const foreignCreate = await createEntryRequest(app, conversationId, {
    projectId: foreignProject.id,
    path: 'foreign.ts',
    kind: 'file',
    content: '',
  })
  assert.equal(foreignCreate.statusCode, 422, foreignCreate.body)
  assert.equal(foreignCreate.json().error.code, 'TARGET_SCOPE_MISMATCH')

  const foreignRename = await renameEntryRequest(app, conversationId, {
    projectId: foreignProject.id,
    path: 'README.md',
    newPath: 'RENAMED.md',
  })
  assert.equal(foreignRename.statusCode, 422, foreignRename.body)
  assert.equal(foreignRename.json().error.code, 'TARGET_SCOPE_MISMATCH')

  const foreignDelete = await deleteEntryRequest(app, conversationId, {
    projectId: foreignProject.id,
    path: 'README.md',
  })
  assert.equal(foreignDelete.statusCode, 422, foreignDelete.body)
  assert.equal(foreignDelete.json().error.code, 'TARGET_SCOPE_MISMATCH')

  // Protected/sensitive existing targets cannot be renamed or deleted.
  for (const protectedPath of ['.git/config', '.relay/control-plane.json', '.env']) {
    const renameProtected = await renameEntryRequest(app, conversationId, {
      projectId: project.id,
      path: protectedPath,
      newPath: 'moved.txt',
    })
    assert.ok(
      renameProtected.statusCode === 403 || renameProtected.statusCode === 415,
      `${protectedPath} rename: ${renameProtected.body}`,
    )
    const deleteProtected = await deleteEntryRequest(app, conversationId, {
      projectId: project.id,
      path: protectedPath,
    })
    assert.equal(deleteProtected.statusCode, 403, `${protectedPath} delete: ${deleteProtected.body}`)
    assert.ok(fs.existsSync(path.join(repo, protectedPath)), protectedPath)
  }

  fs.writeFileSync(path.join(repo, 'secrets.json'), '{"keep":true}\n', 'utf8')
  const deleteSensitive = await deleteEntryRequest(app, conversationId, {
    projectId: project.id,
    path: 'secrets.json',
  })
  assert.equal(deleteSensitive.statusCode, 403, deleteSensitive.body)
  assert.equal(deleteSensitive.json().error.details.reason, 'protected_path')
  assert.ok(fs.existsSync(path.join(repo, 'secrets.json')))

  // Shared project write lock blocks all entry mutations without side effects.
  const locks = new StudioLockService(services.db)
  locks.acquire({
    projectId: project.id,
    conversationId,
    holderKind: 'agent',
    holderId: 'entry-lock-1',
    leaseMs: 60_000,
  })
  const lockedCreate = await createEntryRequest(app, conversationId, {
    projectId: project.id,
    path: 'src/locked.ts',
    kind: 'file',
    content: '',
  })
  assert.equal(lockedCreate.statusCode, 409, lockedCreate.body)
  assert.equal(lockedCreate.json().error.code, 'WRITER_LOCK_CONFLICT')
  assert.ok(!fs.existsSync(path.join(repo, 'src', 'locked.ts')))

  const lockedRename = await renameEntryRequest(app, conversationId, {
    projectId: project.id,
    path: 'src/app.ts',
    newPath: 'src/locked-rename.ts',
  })
  assert.equal(lockedRename.statusCode, 409, lockedRename.body)
  assert.equal(lockedRename.json().error.code, 'WRITER_LOCK_CONFLICT')
  assert.ok(fs.existsSync(path.join(repo, 'src', 'app.ts')))

  const lockedDelete = await deleteEntryRequest(app, conversationId, {
    projectId: project.id,
    path: 'notes.txt',
  })
  assert.equal(lockedDelete.statusCode, 409, lockedDelete.body)
  assert.equal(lockedDelete.json().error.code, 'WRITER_LOCK_CONFLICT')
  assert.ok(fs.existsSync(path.join(repo, 'notes.txt')))
  locks.release(project.id, 'entry-lock-1')

  if (hasJunction) {
    const junctionEscape = await app.inject({
      method: 'GET',
      url: `${base}/tree${query({ projectId: project.id })}`,
    })
    assert.equal(junctionEscape.statusCode, 200, junctionEscape.body)
    const outsideSecret = path.join(env.outsideDir, 'secret.ts')
    const outsideBefore = fs.readFileSync(outsideSecret, 'utf8')
    for (const [method, payload] of [
      ['POST', { projectId: project.id, path: 'escape-dir/new.ts', kind: 'file', content: '' }],
      ['PATCH', { projectId: project.id, path: 'escape-dir/secret.ts', newPath: 'src/stolen.ts' }],
      ['DELETE', { projectId: project.id, path: 'escape-dir/secret.ts' }],
      ['DELETE', { projectId: project.id, path: 'escape-dir', recursive: true }],
    ] as const) {
      const response = await app.inject({
        method,
        url: `${base}/entries`,
        headers: { 'idempotency-key': key('escape') },
        payload,
      })
      assert.equal(response.statusCode, 403, `${method} ${JSON.stringify(payload)}: ${response.body}`)
      assert.equal(response.json().error.code, 'PATH_NOT_ALLOWED')
    }
    assert.equal(fs.readFileSync(outsideSecret, 'utf8'), outsideBefore)
    assert.ok(fs.existsSync(path.join(env.outsideDir, 'secret.ts')))

    // A nested junction inside a directory blocks recursive deletion of that directory.
    const holder = path.join(repo, 'link-holder')
    fs.mkdirSync(holder)
    fs.symlinkSync(
      env.outsideDir,
      path.join(holder, 'nested-escape'),
      process.platform === 'win32' ? 'junction' : 'dir',
    )
    const deleteWithLink = await deleteEntryRequest(app, conversationId, {
      projectId: project.id,
      path: 'link-holder',
      recursive: true,
    })
    assert.equal(deleteWithLink.statusCode, 403, deleteWithLink.body)
    assert.equal(deleteWithLink.json().error.details.reason, 'symlink')
    assert.ok(fs.existsSync(path.join(holder, 'nested-escape')))
    assert.equal(fs.readFileSync(outsideSecret, 'utf8'), outsideBefore)
  }

  // Archived conversations become read-only for entry mutations while reads still work.
  services.db
    .prepare("UPDATE work_conversations SET state = 'archived' WHERE id = ?")
    .run(conversationId)
  const readOnlyCreate = await createEntryRequest(app, conversationId, {
    projectId: project.id,
    path: 'src/archived.ts',
    kind: 'file',
    content: '',
  })
  assert.equal(readOnlyCreate.statusCode, 409, readOnlyCreate.body)
  assert.equal(readOnlyCreate.json().error.code, 'CONVERSATION_READ_ONLY')
  assert.ok(!fs.existsSync(path.join(repo, 'src', 'archived.ts')))

  const readOnlyRename = await renameEntryRequest(app, conversationId, {
    projectId: project.id,
    path: 'src/app.ts',
    newPath: 'src/archived-rename.ts',
  })
  assert.equal(readOnlyRename.statusCode, 409, readOnlyRename.body)
  assert.equal(readOnlyRename.json().error.code, 'CONVERSATION_READ_ONLY')
  assert.ok(fs.existsSync(path.join(repo, 'src', 'app.ts')))

  const readOnlyDelete = await deleteEntryRequest(app, conversationId, {
    projectId: project.id,
    path: 'notes.txt',
  })
  assert.equal(readOnlyDelete.statusCode, 409, readOnlyDelete.body)
  assert.equal(readOnlyDelete.json().error.code, 'CONVERSATION_READ_ONLY')
  assert.ok(fs.existsSync(path.join(repo, 'notes.txt')))

  const readStillWorks = await readFileRequest(app, conversationId, project.id, 'src/app.ts')
  assert.equal(readStillWorks.statusCode, 200, readStillWorks.body)
})

test('project-level workspace search works without a conversation and returns real files and directories safely', async context => {
  const env = await setup(context)
  const { app, project, foreignProject, hasJunction } = env
  const projectSearch = (projectId: string, params: Record<string, string | number | undefined>) =>
    app.inject({
      method: 'GET',
      url: `/api/v1/studio/projects/${projectId}/workspace/search${query(params)}`,
    })

  const src = await projectSearch(project.id, { q: 'src' })
  assert.equal(src.statusCode, 200, src.body)
  const data = src.json().data
  assert.equal(data.workspace.projectCode, 'ORDERS')
  const paths = data.items.map((item: { path: string }) => item.path)
  assert.ok(paths.includes('src'))
  assert.ok(paths.includes('src/app.ts'))
  assert.ok(paths.includes('src/nested'))
  const srcDir = data.items.find((item: { path: string }) => item.path === 'src')
  assert.equal(srcDir.kind, 'directory')
  const appFile = data.items.find((item: { path: string }) => item.path === 'src/app.ts')
  assert.equal(appFile.kind, 'file')
  assert.equal(typeof appFile.size, 'number')

  // Protected, skipped, sensitive and escaped paths never appear.
  for (const secretQuery of ['secret', '.env', 'node_modules', '.relay']) {
    const hidden = await projectSearch(project.id, { q: secretQuery })
    assert.equal(hidden.statusCode, 200, hidden.body)
    assert.deepEqual(hidden.json().data.items, [], secretQuery)
  }
  const gitLike = await projectSearch(project.id, { q: '.git' })
  assert.equal(gitLike.statusCode, 200, gitLike.body)
  assert.ok(
    gitLike
      .json()
      .data.items.every((item: { path: string }) => !item.path.startsWith('.git/')),
  )
  if (hasJunction) {
    const escaped = await projectSearch(project.id, { q: 'escape' })
    assert.equal(escaped.statusCode, 200, escaped.body)
    assert.deepEqual(escaped.json().data.items, [])
  }

  const limited = await projectSearch(project.id, { q: 'nested', limit: 1 })
  assert.equal(limited.statusCode, 200, limited.body)
  assert.equal(limited.json().data.items.length, 1)
  assert.equal(limited.json().data.truncated, true)

  const empty = await projectSearch(project.id, { q: '   ' })
  assert.equal(empty.statusCode, 400, empty.body)
  assert.equal(empty.json().error.code, 'VALIDATION_ERROR')

  const missing = await projectSearch('PRJ-MISSING', { q: 'src' })
  assert.equal(missing.statusCode, 404, missing.body)
  assert.equal(missing.json().error.code, 'RESOURCE_NOT_FOUND')

  const extra = await projectSearch(project.id, { q: 'src', extra: '1' })
  assert.equal(extra.statusCode, 400, extra.body)

  // The foreign project is also searchable by its own id (no conversation
  // membership involved), without cross-project leakage.
  const foreign = await projectSearch(foreignProject.id, { q: 'README' })
  assert.equal(foreign.statusCode, 200, foreign.body)
  assert.ok(
    foreign.json().data.items.some((item: { path: string; kind: string }) =>
      item.path === 'README.md' && item.kind === 'file'),
  )
  assert.ok(
    !foreign.json().data.items.some((item: { path: string }) => item.path.startsWith('src')),
  )
})
