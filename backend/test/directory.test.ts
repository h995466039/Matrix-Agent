import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import test from 'node:test'
import { createTestApp, makeTempDir } from './helper.js'

test('Directory browser lists folders, marks git repositories and rejects files', async () => {
  const root = makeTempDir('relay-directory-')
  const instance = await createTestApp(root)
  const { app } = instance
  try {
    const workspace = path.join(root, 'workspace')
    const repo = path.join(workspace, 'repo-a')
    const plain = path.join(workspace, 'repo-b')
    const hidden = path.join(workspace, '.hidden')
    fs.mkdirSync(path.join(repo, '.git'), { recursive: true })
    fs.mkdirSync(plain, { recursive: true })
    fs.mkdirSync(hidden, { recursive: true })
    const file = path.join(workspace, 'not-a-directory.txt')
    fs.writeFileSync(file, 'nope', 'utf8')

    const listing = await app.inject({
      method: 'GET',
      url: `/api/v1/directories?path=${encodeURIComponent(workspace)}`,
    })
    assert.equal(listing.statusCode, 200, listing.body)
    const directory = listing.json().data.directory
    assert.equal(directory.path, fs.realpathSync.native(workspace))
    assert.equal(directory.parent, fs.realpathSync.native(root))
    assert.equal(directory.isGitRepo, false)
    assert.equal(directory.truncated, false)
    assert.ok(Array.isArray(directory.roots) && directory.roots.length >= 1)
    assert.ok(directory.entries.some((entry: any) => entry.name === 'repo-a' && entry.hasGit === true))
    assert.ok(directory.entries.some((entry: any) => entry.name === 'repo-b' && entry.hasGit === false))
    const hiddenIndex = directory.entries.findIndex((entry: any) => entry.name === '.hidden')
    const plainIndex = directory.entries.findIndex((entry: any) => entry.name === 'repo-a')
    assert.ok(hiddenIndex > plainIndex, 'hidden folders sort after normal folders')

    const self = await app.inject({
      method: 'GET',
      url: `/api/v1/directories?path=${encodeURIComponent(repo)}`,
    })
    assert.equal(self.json().data.directory.isGitRepo, true)

    const missing = await app.inject({
      method: 'GET',
      url: `/api/v1/directories?path=${encodeURIComponent(path.join(root, 'missing'))}`,
    })
    assert.equal(missing.statusCode, 404, missing.body)

    const notDirectory = await app.inject({
      method: 'GET',
      url: `/api/v1/directories?path=${encodeURIComponent(file)}`,
    })
    assert.equal(notDirectory.statusCode, 400, notDirectory.body)
  } finally {
    await instance.close()
  }
})
