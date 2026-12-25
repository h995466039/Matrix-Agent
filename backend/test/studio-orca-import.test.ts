import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import test from 'node:test'
import { deriveAgentToken } from '../src/auth.js'
import { createTempGitRepo, createTestApp, makeTempDir } from './helper.js'

function createOrcaProfile(
  appDataDir: string,
  docs: Record<string, unknown>,
): string {
  const dir = path.join(appDataDir, 'orca', 'profiles', 'local-default')
  fs.mkdirSync(dir, { recursive: true })
  const dbPath = path.join(dir, 'profile-state.db')
  const db = new DatabaseSync(dbPath)
  try {
    db.exec('CREATE TABLE profile_state_documents(domain TEXT PRIMARY KEY, payload TEXT NOT NULL)')
    const insert = db.prepare('INSERT INTO profile_state_documents(domain, payload) VALUES (?, ?)')
    for (const [domain, payload] of Object.entries(docs)) {
      insert.run(domain, JSON.stringify(payload))
    }
  } finally {
    db.close()
  }
  return dbPath
}

function writeOpencodeConfig(homeDir: string): string {
  const dir = path.join(homeDir, '.config', 'opencode')
  fs.mkdirSync(dir, { recursive: true })
  const configPath = path.join(dir, 'opencode.json')
  const config = `{
    // Synthetic Orca/OpenCode configuration for the import test.
    "model": "magpie/workbuddy/hy4std",
    "providers": {
      "magpie": {
        "name": "magpie",
        "package": "aisdk:@ai-sdk/openai-compatible",
        "settings": {
          "apiKey": "sk-orca-secret-should-not-leak",
          "baseURL": "http://127.0.0.1:3425/v1/",
        },
      },
      "remote": {
        "name": "Remote Responses",
        "package": "@ai-sdk/openai",
        "settings": {
          "apiKey": { "env": "REMOTE_KEY" },
          "baseURL": "https://api.example.test/v1",
        },
      },
      "anthropic": {
        "name": "Anthropic",
        "package": "@ai-sdk/anthropic",
        "settings": {
          "apiKey": "sk-anthropic-secret-should-not-leak",
          "baseURL": "https://api.anthropic.test/v1",
        },
      },
    },
  }`
  fs.writeFileSync(configPath, config, 'utf8')
  return configPath
}

test('Orca import detects local projects and OpenCode providers without exposing secrets', async (context) => {
  const root = makeTempDir('relay-orca-import-')
  const appDataDir = path.join(root, 'AppData', 'Roaming')
  const homeDir = path.join(root, 'home')
  fs.mkdirSync(appDataDir, { recursive: true })
  fs.mkdirSync(homeDir, { recursive: true })
  const alphaRepo = createTempGitRepo(root, 'alpha-repo')
  const betaRepo = createTempGitRepo(root, 'beta-repo')
  const plainFolder = path.join(root, 'plain-folder')
  fs.mkdirSync(plainFolder, { recursive: true })
  const profilePath = createOrcaProfile(appDataDir, {
    repos: [
      { id: 'r1', path: alphaRepo.replaceAll('\\', '/'), displayName: 'Alpha Repo', kind: 'git' },
      { id: 'r2', path: betaRepo, displayName: 'Beta Repo', kind: 'git' },
      { id: 'r3', path: plainFolder, displayName: 'Plain Folder', kind: 'folder' },
    ],
    projects: [
      { id: 'p1', displayName: 'Alpha Repo', sourceRepoIds: ['r1'], kind: 'git' },
      { id: 'p2', displayName: 'Beta Repo', sourceRepoIds: ['r2'], kind: 'git' },
      { id: 'p3', displayName: 'Plain Folder', sourceRepoIds: ['r3'], kind: 'folder' },
    ],
    projectHostSetups: [
      {
        id: 'setup-1',
        projectId: 'p1',
        hostId: 'local',
        repoId: 'r1',
        path: alphaRepo.replaceAll('\\', '/'),
        displayName: 'Alpha Repo',
        kind: 'git',
      },
      {
        id: 'setup-2',
        projectId: 'p2',
        hostId: 'local',
        repoId: 'r2',
        path: betaRepo,
        displayName: 'Beta Repo',
        kind: 'git',
      },
      {
        id: 'setup-3',
        projectId: 'p3',
        hostId: 'local',
        repoId: 'r3',
        path: plainFolder,
        displayName: 'Plain Folder',
        kind: 'folder',
      },
      {
        id: 'setup-remote',
        projectId: 'p4',
        hostId: 'ssh-host-1',
        repoId: 'r4',
        path: '/remote/repo',
        displayName: 'Remote Repo',
        kind: 'git',
      },
    ],
  })
  const configPath = writeOpencodeConfig(homeDir)
  process.env.MATRIX_STUDIO_KEY_REMOTE = 'remote-test-key'
  process.env.MATRIX_STUDIO_URL_REMOTE = 'https://api.example.test/v1'
  context.after(() => {
    delete process.env.MATRIX_STUDIO_KEY_REMOTE
    delete process.env.MATRIX_STUDIO_URL_REMOTE
  })

  const instance = await createTestApp(root, {
    orcaAppDataDir: appDataDir,
    orcaHomeDir: homeDir,
  })
  context.after(instance.close)
  const { app } = instance
  const get = async (url: string) => app.inject({ method: 'GET', url })
  const post = async (url: string, payload: unknown, idempotencyKey: string) =>
    app.inject({
      method: 'POST',
      url,
      headers: { 'idempotency-key': idempotencyKey },
      payload: payload as Record<string, unknown>,
    })
  const dataOf = (response: { statusCode: number; body: string; json: () => any }): any => {
    assert.ok(response.statusCode < 400, response.body)
    const body = response.json()
    assert.equal(body.ok, true, response.body)
    return body.data
  }

  const detectedResponse = await get('/api/v1/studio/import/orca')
  const detected = dataOf(detectedResponse)
  assert.equal(detected.detected, true)
  assert.ok(!detectedResponse.body.includes('sk-orca-secret-should-not-leak'))
  assert.ok(!detectedResponse.body.includes('sk-anthropic-secret-should-not-leak'))
  assert.ok(!detectedResponse.body.includes('remote-test-key'))
  assert.equal(detected.sources.orcaProfiles.length, 1)
  assert.equal(detected.sources.orcaProfiles[0].readable, true)
  assert.equal(detected.sources.opencodeConfigs.length, 1)
  assert.equal(detected.sources.opencodeConfigs[0].providerCount, 3)
  assert.ok(detected.sources.orcaProfiles[0].path.includes('profile-state.db'))
  assert.equal(detected.sources.opencodeConfigs[0].path, configPath)

  assert.equal(detected.projects.length, 3)
  const alpha = detected.projects.find((item: any) => item.name === 'Alpha Repo')
  const beta = detected.projects.find((item: any) => item.name === 'Beta Repo')
  const plain = detected.projects.find((item: any) => item.name === 'Plain Folder')
  assert.ok(alpha && beta && plain)
  assert.equal(alpha.eligible, true)
  assert.equal(alpha.gitRepo, true)
  assert.equal(alpha.suggestedCode, 'ALPHA_REPO')
  assert.equal(path.basename(alpha.path).toLowerCase(), 'alpha-repo')
  assert.equal(beta.eligible, true)
  assert.equal(beta.suggestedCode, 'BETA_REPO')
  assert.equal(plain.eligible, false)
  assert.equal(plain.gitRepo, false)
  assert.match(String(plain.reason), /Git|仓库|目录/)

  const magpie = detected.providers.find((item: any) => item.sourceKey === 'magpie')
  const remote = detected.providers.find((item: any) => item.sourceKey === 'remote')
  const anthropic = detected.providers.find((item: any) => item.sourceKey === 'anthropic')
  assert.ok(magpie && remote && anthropic)
  assert.equal(magpie.protocol, 'openai-compatible')
  assert.equal(magpie.endpoint, 'http://127.0.0.1:3425/v1')
  assert.equal(magpie.credential.kind, 'inline')
  assert.equal(magpie.credential.suggestedCredentialRef, 'env:MATRIX_STUDIO_KEY_MAGPIE')
  assert.equal(magpie.credential.keyEnvName, 'MATRIX_STUDIO_KEY_MAGPIE')
  assert.equal(magpie.credential.urlEnvName, 'MATRIX_STUDIO_URL_MAGPIE')
  assert.equal(magpie.credential.requiresEnvSetup, true)
  assert.equal(Object.hasOwn(magpie.credential, 'apiKey'), false)
  assert.deepEqual(magpie.suggestedModels, ['workbuddy/hy4std'])
  assert.equal(remote.protocol, 'openai-responses')
  assert.equal(remote.endpoint, 'https://api.example.test/v1')
  assert.equal(remote.credential.kind, 'env')
  assert.equal(remote.credential.sourceEnvVar, 'REMOTE_KEY')
  assert.equal(remote.credential.envReady, true)
  assert.equal(remote.credential.requiresEnvSetup, false)
  assert.equal(remote.eligible, true)
  assert.equal(anthropic.eligible, false)
  assert.match(String(anthropic.reason), /协议暂不支持/)

  const emptyImport = await post('/api/v1/studio/import/orca', {}, 'orca-empty-1')
  assert.equal(emptyImport.statusCode, 400)

  const plaintextRejected = dataOf(
    await post(
      '/api/v1/studio/import/orca',
      { providers: [{ id: magpie.id, credentialRef: 'sk-plaintext-not-allowed' }] },
      'orca-plaintext-1',
    ),
  )
  assert.equal(plaintextRejected.results.length, 1)
  assert.equal(plaintextRejected.results[0].status, 'failed')
  assert.match(String(plaintextRejected.results[0].message), /凭据引用必须是/)
  assert.equal(
    (await get('/api/v1/studio/providers')).json().data.items.filter((item: any) =>
      item.name === 'magpie',
    ).length,
    0,
  )

  const importBody = {
    projects: [
      { id: alpha.id, code: 'ORCA_ALPHA' },
      { id: beta.id },
    ],
    providers: [{ id: magpie.id }, { id: remote.id }],
  }
  const importResponse = await post('/api/v1/studio/import/orca', importBody, 'orca-import-1')
  const imported = dataOf(importResponse)
  assert.equal(imported.results.length, 4)
  const projectResults = imported.results.filter((item: any) => item.kind === 'project')
  const providerResults = imported.results.filter((item: any) => item.kind === 'provider')
  assert.deepEqual(projectResults.map((item: any) => item.status), ['imported', 'imported'])
  assert.equal(projectResults[0].code, 'ORCA_ALPHA')
  assert.equal(projectResults[1].code, 'BETA_REPO')

  const magpieImport = providerResults.find((item: any) => item.id === magpie.id)
  const remoteImport = providerResults.find((item: any) => item.id === remote.id)
  assert.equal(magpieImport.status, 'imported')
  assert.equal(magpieImport.credentialState, 'missing')
  assert.match(String(magpieImport.message), /MATRIX_STUDIO_KEY_MAGPIE/)
  assert.match(String(magpieImport.message), /workbuddy\/hy4std/)
  assert.equal(remoteImport.status, 'imported')
  assert.equal(remoteImport.credentialState, 'ready')
  assert.ok(!importResponse.body.includes('sk-orca-secret-should-not-leak'))
  assert.ok(!importResponse.body.includes('remote-test-key'))

  const projects = (await get('/api/v1/projects')).json().data.items
  assert.ok(projects.some((item: any) => item.code === 'ORCA_ALPHA' && item.name === 'Alpha Repo'))
  assert.ok(projects.some((item: any) => item.code === 'BETA_REPO' && item.name === 'Beta Repo'))
  const providers = (await get('/api/v1/studio/providers')).json().data.items
  assert.ok(providers.some((item: any) => item.id === magpieImport.providerId && item.name === 'magpie'))
  assert.ok(
    providers.some(
      (item: any) => item.id === remoteImport.providerId && item.name === 'Remote Responses',
    ),
  )
  assert.ok(
    !JSON.stringify(providers).includes('sk-orca-secret-should-not-leak'),
    'provider list must not contain imported plaintext secrets',
  )

  const replay = dataOf(
    await post('/api/v1/studio/import/orca', importBody, 'orca-import-1'),
  )
  assert.deepEqual(
    replay.results.map((item: any) => [item.kind, item.status, item.projectId ?? item.providerId]),
    imported.results.map((item: any) => [item.kind, item.status, item.projectId ?? item.providerId]),
  )

  const redetected = dataOf(await get('/api/v1/studio/import/orca'))
  const alphaAfter = redetected.projects.find((item: any) => item.id === alpha.id)
  const betaAfter = redetected.projects.find((item: any) => item.id === beta.id)
  const magpieAfter = redetected.providers.find((item: any) => item.id === magpie.id)
  const remoteAfter = redetected.providers.find((item: any) => item.id === remote.id)
  assert.equal(alphaAfter.eligible, false)
  assert.equal(alphaAfter.existingCode, 'ORCA_ALPHA')
  assert.equal(betaAfter.eligible, false)
  assert.equal(betaAfter.existingCode, 'BETA_REPO')
  assert.equal(magpieAfter.eligible, false)
  assert.equal(magpieAfter.existingProviderId, magpieImport.providerId)
  assert.equal(remoteAfter.eligible, false)
  assert.equal(remoteAfter.existingProviderId, remoteImport.providerId)

  const skipped = dataOf(
    await post('/api/v1/studio/import/orca', importBody, 'orca-import-2'),
  )
  assert.deepEqual(
    skipped.results.map((item: any) => item.status),
    ['skipped', 'skipped', 'skipped', 'skipped'],
  )
  assert.equal((await get('/api/v1/projects')).json().data.items.length, 2)
  assert.equal((await get('/api/v1/studio/providers')).json().data.items.length, 2)

  // The profile path variable keeps the fixture reference explicit for linters.
  assert.ok(fs.existsSync(profilePath))
})

test('Orca import reports absent sources and keeps POST operator-only', async (context) => {
  const root = makeTempDir('relay-orca-empty-')
  const appDataDir = path.join(root, 'empty-appdata')
  const homeDir = path.join(root, 'empty-home')
  fs.mkdirSync(appDataDir, { recursive: true })
  fs.mkdirSync(homeDir, { recursive: true })
  const instance = await createTestApp(root, {
    orcaAppDataDir: appDataDir,
    orcaHomeDir: homeDir,
    authToken: 'operator-secret',
  })
  context.after(instance.close)
  const { app } = instance
  const detected = await app.inject({
    method: 'GET',
    url: '/api/v1/studio/import/orca',
    headers: { authorization: 'Bearer operator-secret' },
  })
  assert.equal(detected.statusCode, 200)
  const body = detected.json()
  assert.equal(body.ok, true)
  assert.equal(body.data.detected, false)
  assert.deepEqual(body.data.projects, [])
  assert.deepEqual(body.data.providers, [])
  assert.deepEqual(body.data.sources, { orcaProfiles: [], opencodeConfigs: [] })

  const agentToken = deriveAgentToken('operator-secret')
  const forbidden = await app.inject({
    method: 'POST',
    url: '/api/v1/studio/import/orca',
    headers: {
      authorization: `Bearer ${agentToken}`,
      'idempotency-key': 'agent-import-1',
    },
    payload: { projects: [{ id: 'orca-project-x' }] },
  })
  assert.equal(forbidden.statusCode, 403)
  assert.equal(forbidden.json().error.code, 'FORBIDDEN')
})
