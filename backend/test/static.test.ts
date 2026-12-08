import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { createTestApp, makeTempDir } from './helper.js'

test('the built frontend is served on the API origin with SPA fallback', async () => {
  const root = makeTempDir('relay-static-')
  const webDir = path.join(root, 'web')
  fs.mkdirSync(path.join(webDir, 'assets'), { recursive: true })
  fs.writeFileSync(
    path.join(webDir, 'index.html'),
    '<!doctype html><html><body><div id="root"></div></body></html>',
    'utf8',
  )
  fs.writeFileSync(path.join(webDir, 'assets', 'app.js'), 'console.log("ok")', 'utf8')
  const instance = await createTestApp(root, { webDir })
  const { app } = instance
  try {
    const home = await app.inject({ method: 'GET', url: '/' })
    assert.equal(home.statusCode, 200)
    assert.match(home.headers['content-type'] as string, /text\/html/)
    assert.match(home.body, /<div id="root">/)
    assert.equal(home.headers['cache-control'], 'no-cache')

    const asset = await app.inject({ method: 'GET', url: '/assets/app.js' })
    assert.equal(asset.statusCode, 200)
    assert.equal(asset.body, 'console.log("ok")')
    assert.match(asset.headers['cache-control'] as string, /immutable/)

    // Rebuilding the SPA replaces hashed filenames after the server is already
    // listening; those new files must be served without a restart.
    fs.writeFileSync(path.join(webDir, 'assets', 'index-newhash.js'), 'console.log("new")', 'utf8')
    const rebuiltAsset = await app.inject({ method: 'GET', url: '/assets/index-newhash.js' })
    assert.equal(rebuiltAsset.statusCode, 200)
    assert.equal(rebuiltAsset.body, 'console.log("new")')

    const deepLink = await app.inject({ method: 'GET', url: '/console/settings' })
    assert.equal(deepLink.statusCode, 200)
    assert.match(deepLink.headers['content-type'] as string, /text\/html/)

    const missingAsset = await app.inject({ method: 'GET', url: '/assets/missing.js' })
    assert.equal(missingAsset.statusCode, 404)
    assert.equal(missingAsset.json().error.code, 'RESOURCE_NOT_FOUND')

    const missingApi = await app.inject({ method: 'GET', url: '/api/v1/unknown' })
    assert.equal(missingApi.statusCode, 404)
    assert.equal(missingApi.json().error.code, 'RESOURCE_NOT_FOUND')
  } finally {
    await instance.close()
  }
})
