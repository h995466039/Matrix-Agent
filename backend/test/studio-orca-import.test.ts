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

function writeOpencodeConfigsWithMcp(homeDir: string): { v1Path: string; v2Path: string } {
  const v1Dir = path.join(homeDir, '.config', 'opencode')
  fs.mkdirSync(v1Dir, { recursive: true })
  const v1Path = path.join(v1Dir, 'opencode.json')
  fs.writeFileSync(
    v1Path,
    JSON.stringify(
      {
        mcp: {
          'local-v1': {
            type: 'local',
            command: ['node', 'server.js', '--stdio'],
            environment: {
              MCP_ENV_SECRET: 'mcp-env-secret-should-not-leak',
            },
            enabled: true,
          },
          'remote-v1': {
            type: 'remote',
            url: 'https://mcp.example.test/rpc',
            headers: {
              Authorization: 'Bearer {env:MCP_REMOTE_TOKEN}',
              'X-Custom-Secret': 'mcp-header-secret-should-not-leak',
            },
            enabled: true,
          },
          'plain-remote': {
            type: 'remote',
            url: 'https://plain.example.test/mcp',
            headers: {
              Authorization: 'Bearer mcp-literal-secret-should-not-leak',
            },
          },
          'sse-unsupported': {
            type: 'sse',
            url: 'https://sse.example.test/sse',
          },
        },
      },
      null,
      2,
    ),
    'utf8',
  )
  const v2Dir = path.join(homeDir, '.opencode')
  fs.mkdirSync(v2Dir, { recursive: true })
  const v2Path = path.join(v2Dir, 'opencode.jsonc')
  fs.writeFileSync(
    v2Path,
    `{
      // OpenCode v2 nested MCP server map
      "mcp": {
        "servers": {
          "v2-stdio": {
            "type": "stdio",
            "command": "npx",
            "args": ["-y", "@example/mcp-server"],
          },
          "v2-http": {
            "type": "http",
            "url": "http://127.0.0.1:7777/mcp",
            "headers": { "Authorization": "Bearer {env:V2_SOURCE_TOKEN}" },
          },
        },
      },
    }`,
    'utf8',
  )
  return { v1Path, v2Path }
}

test('Orca import detects and imports MCP servers, SSH hosts, skills, bots and automations safely', async (context) => {
  const root = makeTempDir('relay-orca-import-extended-')
  const appDataDir = path.join(root, 'AppData', 'Roaming')
  const homeDir = path.join(root, 'home')
  fs.mkdirSync(appDataDir, { recursive: true })
  fs.mkdirSync(homeDir, { recursive: true })
  const gammaRepo = createTempGitRepo(root, 'gamma-repo')
  const keyDir = path.join(homeDir, '.ssh')
  fs.mkdirSync(keyDir, { recursive: true })
  const allowedKeyPath = path.join(keyDir, 'id_orca_ed25519')
  fs.writeFileSync(
    allowedKeyPath,
    '-----BEGIN OPENSSH PRIVATE KEY-----\nkey-material-should-not-leak\n-----END OPENSSH PRIVATE KEY-----\n',
    'utf8',
  )
  const outsideDir = path.join(root, 'outside-keys')
  fs.mkdirSync(outsideDir, { recursive: true })
  const outsideKeyPath = path.join(outsideDir, 'id_outside')
  fs.writeFileSync(outsideKeyPath, 'outside-key-material', 'utf8')
  const missingKeyPath = path.join(keyDir, 'id_missing')

  const profilePath = createOrcaProfile(appDataDir, {
    repos: [{ id: 'repo-gamma', path: gammaRepo, displayName: 'Gamma Repo', kind: 'git' }],
    projects: [
      {
        id: 'project-gamma',
        displayName: 'Gamma Repo',
        sourceRepoIds: ['repo-gamma'],
        kind: 'git',
      },
    ],
    projectHostSetups: [
      {
        id: 'setup-gamma',
        projectId: 'project-gamma',
        hostId: 'local',
        repoId: 'repo-gamma',
        path: gammaRepo,
        displayName: 'Gamma Repo',
        kind: 'git',
      },
    ],
    sshTargets: [
      {
        id: 'ssh-key',
        label: 'Orca Key Host',
        configHost: 'key-host',
        host: '192.0.2.10',
        port: 2222,
        username: 'deploy',
        identityFile: allowedKeyPath,
        identitiesOnly: true,
        password: 'ssh-password-should-not-leak',
        passphrase: 'ssh-passphrase-should-not-leak',
      },
      {
        id: 'ssh-agent',
        label: 'Orca Agent Host',
        configHost: 'agent-host',
        host: 'agent.example.test',
        username: 'ops',
      },
      {
        id: 'ssh-outside',
        label: 'Orca Outside Key',
        host: '192.0.2.11',
        username: 'deploy',
        identityFile: outsideKeyPath,
      },
      {
        id: 'ssh-missing',
        label: 'Orca Missing Key',
        host: '192.0.2.12',
        username: 'deploy',
        identityFile: missingKeyPath,
      },
    ],
    bots: [
      {
        id: 'bot-codex-1',
        name: 'Orca Codex Bot',
        hostId: 'local',
        folder: 'workspace/codex',
        agent: 'codex',
        paused: false,
      },
      {
        id: 'bot-claude-1',
        name: 'Orca Claude Bot',
        folder: 'workspace/claude',
        agent: 'claude',
        paused: true,
      },
    ],
    automations: [
      {
        id: 'auto-daily',
        name: 'Orca Daily Review',
        prompt: 'Review the repository and summarize changes',
        agentId: 'codex',
        projectId: 'project-gamma',
        runContext: { repoId: 'repo-gamma', hostId: 'local' },
        rrule: 'FREQ=DAILY;BYHOUR=9;BYMINUTE=30',
        timezone: 'Asia/Shanghai',
        enabled: true,
        precheck: { command: 'git status --short' },
      },
      {
        id: 'auto-weekdays',
        name: 'Orca Weekday Checks',
        prompt: 'Run weekday checks',
        agentId: 'codex',
        runContext: { repoId: 'repo-gamma', hostId: 'local' },
        rrule: 'FREQ=WEEKLY;BYDAY=MO,TU,WE,TH,FR;BYHOUR=8;BYMINUTE=15',
        timezone: 'UTC',
        enabled: false,
      },
      {
        id: 'auto-weekly-sun',
        name: 'Orca Sunday Digest',
        prompt: 'Prepare weekly digest',
        agentId: 'codex',
        projectId: 'project-gamma',
        rrule: 'FREQ=WEEKLY;BYDAY=SU;BYHOUR=6;BYMINUTE=5;INTERVAL=1',
        timezone: 'UTC',
      },
      {
        id: 'auto-hourly',
        name: 'Orca Hourly Watch',
        prompt: 'Watch services hourly',
        agentId: 'codex',
        projectId: 'project-gamma',
        rrule: 'FREQ=HOURLY;BYMINUTE=20',
        timezone: 'UTC',
      },
      {
        id: 'auto-monthly',
        name: 'Orca Monthly Report',
        prompt: 'Monthly report',
        agentId: 'codex',
        projectId: 'project-gamma',
        rrule: 'FREQ=MONTHLY;BYHOUR=9',
        timezone: 'UTC',
      },
      {
        id: 'auto-bad-tz',
        name: 'Orca Bad Timezone',
        prompt: 'Bad timezone automation',
        agentId: 'codex',
        projectId: 'project-gamma',
        rrule: 'FREQ=DAILY;BYHOUR=7;BYMINUTE=0',
        timezone: 'Mars/Olympus',
      },
    ],
  })
  const { v1Path, v2Path } = writeOpencodeConfigsWithMcp(homeDir)

  const globalSkillDir = path.join(appDataDir, 'orca', 'skills')
  const validSkillDir = path.join(globalSkillDir, 'orca-plan')
  fs.mkdirSync(validSkillDir, { recursive: true })
  fs.writeFileSync(
    path.join(validSkillDir, 'SKILL.md'),
    [
      '---',
      'name: orca-plan',
      'title: Orca 计划',
      'description: Imported Orca planning skill',
      '---',
      '',
      '# Orca Plan',
      '',
      'Plan small verifiable steps.',
      '',
    ].join('\n'),
    'utf8',
  )
  const badSkillDir = path.join(globalSkillDir, 'bad-skill')
  fs.mkdirSync(badSkillDir, { recursive: true })
  fs.writeFileSync(path.join(badSkillDir, 'SKILL.md'), 'not a valid skill', 'utf8')
  const botSkillDir = path.join(
    appDataDir,
    'orca',
    'bot-linked-skills',
    'bot-codex-1',
    'skills',
    'orca-review',
  )
  fs.mkdirSync(botSkillDir, { recursive: true })
  fs.writeFileSync(
    path.join(botSkillDir, 'SKILL.md'),
    [
      '---',
      'name: orca-review',
      'title: Orca 审查',
      'description: Imported Orca review skill',
      '---',
      '',
      '# Orca Review',
      '',
      'Review correctness and compatibility.',
      '',
    ].join('\n'),
    'utf8',
  )

  process.env.MATRIX_STUDIO_KEY_REMOTE_V1 = 'mcp-env-token-should-not-leak'
  context.after(() => {
    delete process.env.MATRIX_STUDIO_KEY_REMOTE_V1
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
  const assertNoLeakedSecrets = (body: string) => {
    for (const secret of [
      'mcp-env-secret-should-not-leak',
      'mcp-header-secret-should-not-leak',
      'mcp-literal-secret-should-not-leak',
      'mcp-env-token-should-not-leak',
      'ssh-password-should-not-leak',
      'ssh-passphrase-should-not-leak',
      'key-material-should-not-leak',
      'outside-key-material',
    ]) {
      assert.ok(!body.includes(secret), `response must not leak secret: ${secret}`)
    }
  }

  const detectResponse = await get('/api/v1/studio/import/orca')
  assertNoLeakedSecrets(detectResponse.body)
  const detected = dataOf(detectResponse)
  assert.equal(detected.detected, true)
  assert.equal(detected.sources.orcaProfiles.length, 1)
  assert.equal(detected.sources.orcaProfiles[0].sshTargetCount, 4)
  assert.equal(detected.sources.orcaProfiles[0].botCount, 2)
  assert.equal(detected.sources.orcaProfiles[0].automationCount, 6)
  assert.equal(detected.sources.opencodeConfigs.length, 2)
  const v1Source = detected.sources.opencodeConfigs.find((item: any) => item.path === v1Path)
  const v2Source = detected.sources.opencodeConfigs.find((item: any) => item.path === v2Path)
  assert.equal(v1Source.mcpServerCount, 4)
  assert.equal(v2Source.mcpServerCount, 2)
  assert.ok(detected.skillSources.length >= 2)

  assert.equal(detected.mcpServers.length, 6)
  const localV1 = detected.mcpServers.find((item: any) => item.sourceKey === 'local-v1')
  const remoteV1 = detected.mcpServers.find((item: any) => item.sourceKey === 'remote-v1')
  const plainRemote = detected.mcpServers.find((item: any) => item.sourceKey === 'plain-remote')
  const sseUnsupported = detected.mcpServers.find(
    (item: any) => item.sourceKey === 'sse-unsupported',
  )
  const v2Stdio = detected.mcpServers.find((item: any) => item.sourceKey === 'v2-stdio')
  const v2Http = detected.mcpServers.find((item: any) => item.sourceKey === 'v2-http')
  assert.ok(localV1 && remoteV1 && plainRemote && sseUnsupported && v2Stdio && v2Http)
  assert.equal(localV1.transport, 'stdio')
  assert.equal(localV1.command, 'node')
  assert.deepEqual(localV1.args, ['server.js', '--stdio'])
  assert.equal(localV1.eligible, true)
  assert.equal(localV1.enabledOnImport, false)
  assert.equal(localV1.credentialRef, null)
  assert.equal(localV1.hasRedactedSecrets, true)
  assert.equal(remoteV1.transport, 'http')
  assert.equal(remoteV1.url, 'https://mcp.example.test/rpc')
  assert.equal(remoteV1.credentialRef, 'env:MATRIX_STUDIO_KEY_REMOTE_V1')
  assert.equal(remoteV1.keyEnvName, 'MATRIX_STUDIO_KEY_REMOTE_V1')
  assert.equal(remoteV1.sourceEnvVar, 'MCP_REMOTE_TOKEN')
  assert.equal(remoteV1.envReady, true)
  assert.equal(remoteV1.requiresEnvSetup, false)
  assert.equal(remoteV1.eligible, true)
  assert.equal(plainRemote.credentialRef, null)
  assert.equal(plainRemote.hasRedactedSecrets, true)
  assert.equal(plainRemote.requiresEnvSetup, true)
  assert.equal(plainRemote.eligible, true)
  assert.equal(sseUnsupported.supported, false)
  assert.equal(sseUnsupported.eligible, false)
  assert.match(String(sseUnsupported.reason), /sse/i)
  assert.equal(v2Stdio.transport, 'stdio')
  assert.equal(v2Stdio.command, 'npx')
  assert.deepEqual(v2Stdio.args, ['-y', '@example/mcp-server'])
  assert.equal(v2Stdio.eligible, true)
  assert.equal(v2Http.transport, 'http')
  assert.equal(v2Http.credentialRef, 'env:MATRIX_STUDIO_KEY_V2_HTTP')
  assert.equal(v2Http.sourceEnvVar, 'V2_SOURCE_TOKEN')
  assert.equal(v2Http.envReady, false)
  assert.equal(v2Http.requiresEnvSetup, true)
  assert.equal(v2Http.eligible, true)

  assert.equal(detected.sshHosts.length, 4)
  const keyHost = detected.sshHosts.find((item: any) => item.name === 'Orca Key Host')
  const agentHost = detected.sshHosts.find((item: any) => item.name === 'Orca Agent Host')
  const outsideHost = detected.sshHosts.find((item: any) => item.name === 'Orca Outside Key')
  const missingHost = detected.sshHosts.find((item: any) => item.name === 'Orca Missing Key')
  assert.ok(keyHost && agentHost && outsideHost && missingHost)
  assert.equal(keyHost.address, '192.0.2.10')
  assert.equal(keyHost.port, 2222)
  assert.equal(keyHost.user, 'deploy')
  assert.equal(keyHost.auth, 'key')
  assert.equal(keyHost.credentialRef, allowedKeyPath)
  assert.equal(keyHost.eligible, true)
  assert.equal(agentHost.auth, 'agent')
  assert.equal(agentHost.credentialRef, null)
  assert.equal(agentHost.port, 22)
  assert.equal(agentHost.eligible, true)
  assert.equal(outsideHost.auth, 'key')
  assert.equal(outsideHost.credentialRef, null)
  assert.equal(outsideHost.eligible, false)
  assert.match(String(outsideHost.reason), /私钥目录/)
  assert.equal(missingHost.auth, 'key')
  assert.equal(missingHost.eligible, false)
  assert.match(String(missingHost.reason), /不存在|不可访问/)

  const skillPlan = detected.skills.find((item: any) => item.key === 'orca-plan')
  const skillReview = detected.skills.find((item: any) => item.key === 'orca-review')
  const badSkill = detected.skills.find(
    (item: any) => item.sourcePath.endsWith(path.join('bad-skill', 'SKILL.md')),
  )
  assert.ok(skillPlan && skillReview && badSkill)
  assert.equal(skillPlan.eligible, true)
  assert.equal(skillPlan.name, 'Orca 计划')
  assert.equal(skillPlan.sourceKind, 'global')
  assert.equal(skillReview.eligible, true)
  assert.equal(skillReview.sourceKind, 'bot')
  assert.equal(skillReview.botId, 'bot-codex-1')
  assert.equal(badSkill.eligible, false)
  assert.match(String(badSkill.reason), /技能/)

  const botCodex = detected.bots.find((item: any) => item.name === 'Orca Codex Bot')
  const botClaude = detected.bots.find((item: any) => item.name === 'Orca Claude Bot')
  assert.ok(botCodex && botClaude)
  assert.equal(botCodex.eligible, true)
  assert.equal(botCodex.agent, 'codex')
  assert.equal(botCodex.folder, 'workspace/codex')
  assert.match(botCodex.bio, /Orca/)
  assert.match(botCodex.bio, /codex/)
  assert.match(botClaude.bio, /workspace\/claude/)
  assert.equal(botCodex.eligible, true)

  const autoDaily = detected.automations.find((item: any) => item.name === 'Orca Daily Review')
  const autoWeekdays = detected.automations.find(
    (item: any) => item.name === 'Orca Weekday Checks',
  )
  const autoSunday = detected.automations.find((item: any) => item.name === 'Orca Sunday Digest')
  const autoHourly = detected.automations.find((item: any) => item.name === 'Orca Hourly Watch')
  const autoMonthly = detected.automations.find(
    (item: any) => item.name === 'Orca Monthly Report',
  )
  const autoBadTz = detected.automations.find((item: any) => item.name === 'Orca Bad Timezone')
  assert.ok(autoDaily && autoWeekdays && autoSunday && autoHourly && autoMonthly && autoBadTz)
  assert.equal(autoDaily.schedule, 'daily')
  assert.equal(autoDaily.at, '09:30')
  assert.equal(autoDaily.timeZone, 'Asia/Shanghai')
  assert.equal(autoDaily.precheckCommand, 'git status --short')
  assert.equal(autoDaily.projectPath, gammaRepo)
  assert.equal(autoDaily.eligible, false)
  assert.match(String(autoDaily.reason), /Bot/)
  assert.equal(autoWeekdays.schedule, 'weekdays')
  assert.equal(autoWeekdays.at, '08:15')
  assert.equal(autoWeekdays.weekday, null)
  assert.equal(autoSunday.schedule, 'weekly')
  assert.equal(autoSunday.weekday, 0)
  assert.equal(autoSunday.at, '06:05')
  assert.equal(autoHourly.schedule, 'hourly')
  assert.equal(autoHourly.at, '00:20')
  assert.equal(autoMonthly.schedule, 'custom')
  assert.equal(autoMonthly.at, '09:00')
  assert.equal(autoMonthly.eligible, false)
  assert.match(String(autoMonthly.reason), /Bot/)
  assert.equal(autoBadTz.schedule, 'daily')
  assert.equal(autoBadTz.eligible, false)
  assert.match(String(autoBadTz.reason), /时区/)

  const importBody = {
    projects: [{ id: detected.projects.find((item: any) => item.name === 'Gamma Repo').id }],
    mcpServers: [localV1, remoteV1, plainRemote, v2Stdio, v2Http].map((item: any) => ({
      id: item.id,
    })),
    sshHosts: [{ id: keyHost.id }, { id: agentHost.id }],
    skills: [{ id: skillPlan.id }, { id: skillReview.id }],
    bots: [{ id: botCodex.id }, { id: botClaude.id }],
  }
  const importResponse = await post('/api/v1/studio/import/orca', importBody, 'orca-extended-1')
  assertNoLeakedSecrets(importResponse.body)
  const imported = dataOf(importResponse)
  assert.equal(imported.results.length, 12)
  assert.deepEqual(
    imported.results.map((item: any) => item.status),
    Array(12).fill('imported'),
  )
  const mcpResults = imported.results.filter((item: any) => item.kind === 'mcp_server')
  const sshResults = imported.results.filter((item: any) => item.kind === 'ssh_host')
  const skillResults = imported.results.filter((item: any) => item.kind === 'skill')
  const botResults = imported.results.filter((item: any) => item.kind === 'bot')
  assert.equal(mcpResults.length, 5)
  assert.equal(sshResults.length, 2)
  assert.equal(skillResults.length, 2)
  assert.equal(botResults.length, 2)
  assert.ok(mcpResults.every((item: any) => item.mcpServerId && /默认停用/.test(item.message)))
  const localResult = mcpResults.find((item: any) => item.id === localV1.id)
  const v2HttpResult = mcpResults.find((item: any) => item.id === v2Http.id)
  const plainRemoteResult = mcpResults.find((item: any) => item.id === plainRemote.id)
  assert.match(String(localResult.message), /环境变量|请求头|凭据/)
  assert.match(String(v2HttpResult.message), /MATRIX_STUDIO_KEY_V2_HTTP/)
  assert.match(String(plainRemoteResult.message), /手动配置凭据/)
  assert.ok(sshResults.every((item: any) => item.sshHostId && /SSH 主机/.test(item.message)))
  assert.ok(skillResults.every((item: any) => item.skillId && /技能/.test(item.message)))
  assert.ok(botResults.every((item: any) => item.botId && /默认停用/.test(item.message)))
  const codexBotId = botResults.find((item: any) => item.name === 'Orca Codex Bot').botId

  const db = instance.services.db
  const mcpRows = db.prepare('SELECT * FROM studio_mcp_servers ORDER BY name ASC').all() as Array<
    Record<string, unknown>
  >
  assert.equal(mcpRows.length, 5)
  assert.ok(mcpRows.every((row) => Number(row.enabled) === 0))
  const remoteRow = mcpRows.find((row) => row.name === 'remote-v1')
  const v2HttpRow = mcpRows.find((row) => row.name === 'v2-http')
  const localRow = mcpRows.find((row) => row.name === 'local-v1')
  assert.equal(remoteRow?.credential_ref, 'env:MATRIX_STUDIO_KEY_REMOTE_V1')
  assert.equal(v2HttpRow?.credential_ref, 'env:MATRIX_STUDIO_KEY_V2_HTTP')
  assert.equal(localRow?.command, 'node')
  assert.deepEqual(JSON.parse(String(localRow?.args_json)), ['server.js', '--stdio'])
  assertNoLeakedSecrets(JSON.stringify(mcpRows))

  const sshRows = db.prepare('SELECT * FROM studio_ssh_hosts ORDER BY name ASC').all() as Array<
    Record<string, unknown>
  >
  assert.equal(sshRows.length, 2)
  const keyRow = sshRows.find((row) => row.name === 'Orca Key Host')
  const agentRow = sshRows.find((row) => row.name === 'Orca Agent Host')
  assert.equal(keyRow?.auth, 'key')
  assert.equal(keyRow?.credential_ref, allowedKeyPath)
  assert.equal(agentRow?.auth, 'agent')
  assert.equal(agentRow?.credential_ref, null)
  assertNoLeakedSecrets(JSON.stringify(sshRows))

  const skillRows = db
    .prepare("SELECT * FROM studio_skills WHERE key IN ('orca-plan', 'orca-review') ORDER BY key ASC")
    .all() as Array<Record<string, unknown>>
  assert.equal(skillRows.length, 2)
  assert.ok(skillRows.every((row) => row.origin === 'import' && Number(row.enabled) === 1))
  assert.match(String(skillRows.find((row) => row.key === 'orca-plan')?.body), /Orca Plan/)

  const botRows = db
    .prepare("SELECT * FROM studio_profiles WHERE kind = 'bot' AND name LIKE 'Orca %' ORDER BY name ASC")
    .all() as Array<Record<string, unknown>>
  assert.equal(botRows.length, 2)
  assert.ok(botRows.every((row) => Number(row.enabled) === 0))
  const codexRow = botRows.find((row) => row.name === 'Orca Codex Bot')
  assert.match(String(codexRow?.bio), /从 Orca 导入/)
  assert.match(String(codexRow?.bio), /codex/)
  assert.match(String(codexRow?.bio), /workspace\/codex/)
  assert.equal(Number(db.prepare("SELECT COUNT(*) AS count FROM studio_automations").get()!.count), 0)
  assertNoLeakedSecrets(JSON.stringify(botRows))

  const detectedAfterImport = dataOf(await get('/api/v1/studio/import/orca'))
  for (const sourceKey of ['local-v1', 'remote-v1', 'plain-remote', 'v2-stdio', 'v2-http']) {
    const item = detectedAfterImport.mcpServers.find((entry: any) => entry.sourceKey === sourceKey)
    assert.equal(item.eligible, false)
    assert.ok(item.existingServerId)
  }
  const keyHostAfter = detectedAfterImport.sshHosts.find(
    (item: any) => item.name === 'Orca Key Host',
  )
  const agentHostAfter = detectedAfterImport.sshHosts.find(
    (item: any) => item.name === 'Orca Agent Host',
  )
  assert.equal(keyHostAfter.eligible, false)
  assert.ok(keyHostAfter.existingHostId)
  assert.equal(agentHostAfter.eligible, false)
  assert.ok(agentHostAfter.existingHostId)
  const planAfter = detectedAfterImport.skills.find((item: any) => item.key === 'orca-plan')
  const reviewAfter = detectedAfterImport.skills.find((item: any) => item.key === 'orca-review')
  assert.equal(planAfter.eligible, false)
  assert.ok(planAfter.existingSkillId)
  assert.equal(reviewAfter.eligible, false)
  assert.ok(reviewAfter.existingSkillId)
  const codexAfter = detectedAfterImport.bots.find((item: any) => item.name === 'Orca Codex Bot')
  assert.equal(codexAfter.eligible, false)
  assert.equal(codexAfter.existingBotId, codexBotId)
  const dailyAfterImport = detectedAfterImport.automations.find(
    (item: any) => item.name === 'Orca Daily Review',
  )
  assert.equal(dailyAfterImport.eligible, false)
  assert.match(String(dailyAfterImport.reason), /停用/)

  // Enable the imported Codex bot through the real profile API, then rescan.
  const patchResponse = await app.inject({
    method: 'PATCH',
    url: `/api/v1/studio/profiles/${codexBotId}`,
    headers: { 'idempotency-key': 'orca-enable-codex-bot' },
    payload: { expectedVersion: 1, enabled: true },
  })
  assert.ok(patchResponse.statusCode < 400, patchResponse.body)

  const detectedEnabled = dataOf(await get('/api/v1/studio/import/orca'))
  const eligibleDaily = detectedEnabled.automations.find(
    (item: any) => item.name === 'Orca Daily Review',
  )
  const eligibleWeekdays = detectedEnabled.automations.find(
    (item: any) => item.name === 'Orca Weekday Checks',
  )
  const eligibleSunday = detectedEnabled.automations.find(
    (item: any) => item.name === 'Orca Sunday Digest',
  )
  const eligibleHourly = detectedEnabled.automations.find(
    (item: any) => item.name === 'Orca Hourly Watch',
  )
  const eligibleMonthly = detectedEnabled.automations.find(
    (item: any) => item.name === 'Orca Monthly Report',
  )
  const stillBadTz = detectedEnabled.automations.find(
    (item: any) => item.name === 'Orca Bad Timezone',
  )
  assert.equal(eligibleDaily.eligible, true)
  assert.equal(eligibleDaily.ownerId, codexBotId)
  assert.equal(eligibleDaily.ownerVersion, 2)
  assert.ok(eligibleDaily.projectId)
  assert.equal(eligibleWeekdays.eligible, true)
  assert.equal(eligibleSunday.eligible, true)
  assert.equal(eligibleHourly.eligible, true)
  assert.equal(eligibleMonthly.eligible, true)
  assert.equal(eligibleMonthly.schedule, 'custom')
  assert.equal(stillBadTz.eligible, false)

  const automationImportResponse = await post(
    '/api/v1/studio/import/orca',
    {
      automations: [eligibleDaily, eligibleWeekdays, eligibleSunday, eligibleHourly, eligibleMonthly].map(
        (item: any) => ({ id: item.id }),
      ),
    },
    'orca-extended-automations-1',
  )
  assertNoLeakedSecrets(automationImportResponse.body)
  const automationImported = dataOf(automationImportResponse)
  assert.equal(automationImported.results.length, 5)
  assert.deepEqual(
    automationImported.results.map((item: any) => item.status),
    ['imported', 'imported', 'imported', 'imported', 'imported'],
  )
  assert.ok(
    automationImported.results.every(
      (item: any) =>
        item.kind === 'automation' && item.automationId && /默认停用/.test(item.message),
    ),
  )

  const automationRows = db
    .prepare('SELECT * FROM studio_automations ORDER BY name ASC')
    .all() as Array<Record<string, unknown>>
  assert.equal(automationRows.length, 5)
  assert.ok(automationRows.every((row) => Number(row.enabled) === 0))
  const dailyRow = automationRows.find((row) => row.name === 'Orca Daily Review')
  const weekdaysRow = automationRows.find((row) => row.name === 'Orca Weekday Checks')
  const sundayRow = automationRows.find((row) => row.name === 'Orca Sunday Digest')
  const hourlyRow = automationRows.find((row) => row.name === 'Orca Hourly Watch')
  const monthlyRow = automationRows.find((row) => row.name === 'Orca Monthly Report')
  assert.equal(dailyRow?.schedule, 'daily')
  assert.equal(dailyRow?.at_time, '09:30')
  assert.equal(dailyRow?.time_zone, 'Asia/Shanghai')
  assert.equal(dailyRow?.weekday, null)
  assert.equal(dailyRow?.instruction, 'Review the repository and summarize changes')
  assert.equal(dailyRow?.precheck_json, JSON.stringify({ command: 'git status --short' }))
  assert.deepEqual(JSON.parse(String(dailyRow?.project_ids_json)), [eligibleDaily.projectId])
  assert.deepEqual(JSON.parse(String(dailyRow?.owner_json)), {
    kind: 'bot',
    id: codexBotId,
    version: 2,
  })
  assert.equal(weekdaysRow?.schedule, 'weekdays')
  assert.equal(weekdaysRow?.at_time, '08:15')
  assert.equal(weekdaysRow?.weekday, null)
  assert.equal(sundayRow?.schedule, 'weekly')
  assert.equal(sundayRow?.weekday, 0)
  assert.equal(sundayRow?.at_time, '06:05')
  assert.equal(hourlyRow?.schedule, 'hourly')
  assert.equal(hourlyRow?.at_time, '00:20')
  assert.equal(monthlyRow?.schedule, 'custom')
  assert.equal(monthlyRow?.rrule, 'FREQ=MONTHLY;BYHOUR=9')
  assert.ok(monthlyRow?.dtstart)
  assertNoLeakedSecrets(JSON.stringify(automationRows))

  const detectedFinal = dataOf(await get('/api/v1/studio/import/orca'))
  for (const name of [
    'Orca Daily Review',
    'Orca Weekday Checks',
    'Orca Sunday Digest',
    'Orca Hourly Watch',
    'Orca Monthly Report',
  ]) {
    const item = detectedFinal.automations.find((entry: any) => entry.name === name)
    assert.equal(item.eligible, false)
    assert.ok(item.existingAutomationId)
  }

  const rescanSkipBody = {
    mcpServers: [{ id: localV1.id }],
    sshHosts: [{ id: keyHost.id }],
    skills: [{ id: skillPlan.id }],
    bots: [{ id: botCodex.id }],
    automations: [{ id: eligibleDaily.id }],
  }
  const skipResponse = await post('/api/v1/studio/import/orca', rescanSkipBody, 'orca-extended-skip-1')
  assertNoLeakedSecrets(skipResponse.body)
  const skipped = dataOf(skipResponse)
  assert.deepEqual(
    skipped.results.map((item: any) => item.status),
    ['skipped', 'skipped', 'skipped', 'skipped', 'skipped'],
  )
  assert.ok(skipped.results.find((item: any) => item.kind === 'mcp_server').mcpServerId)
  assert.ok(skipped.results.find((item: any) => item.kind === 'ssh_host').sshHostId)
  assert.ok(skipped.results.find((item: any) => item.kind === 'skill').skillId)
  assert.ok(skipped.results.find((item: any) => item.kind === 'bot').botId)
  assert.ok(skipped.results.find((item: any) => item.kind === 'automation').automationId)

  assert.ok(fs.existsSync(profilePath))
})

test('Orca import maps additional common RRULE forms exactly and rejects unsupported schedules', async (context) => {
  const root = makeTempDir('relay-orca-import-rrule-')
  const appDataDir = path.join(root, 'AppData', 'Roaming')
  const homeDir = path.join(root, 'home')
  fs.mkdirSync(appDataDir, { recursive: true })
  fs.mkdirSync(homeDir, { recursive: true })
  const repoPath = createTempGitRepo(root, 'rrule-repo')
  const makeAutomation = (
    id: string,
    name: string,
    rrule: string,
    runContext: Record<string, unknown> = { repoId: 'rrule-repo-id', hostId: 'local' },
  ) => ({
    id,
    name,
    prompt: `Run ${name}`,
    agentId: 'codex',
    projectId: 'rrule-project-id',
    runContext,
    rrule,
    timezone: 'UTC',
  })
  const profilePath = createOrcaProfile(appDataDir, {
    repos: [{ id: 'rrule-repo-id', path: repoPath, displayName: 'RRULE Repo', kind: 'git' }],
    projects: [
      {
        id: 'rrule-project-id',
        displayName: 'RRULE Repo',
        sourceRepoIds: ['rrule-repo-id'],
        kind: 'git',
      },
    ],
    projectHostSetups: [
      {
        id: 'rrule-setup',
        projectId: 'rrule-project-id',
        hostId: 'local',
        repoId: 'rrule-repo-id',
        path: repoPath,
        displayName: 'RRULE Repo',
        kind: 'git',
      },
    ],
    bots: [
      {
        id: 'bot-rrule',
        name: 'RRULE Bot',
        hostId: 'local',
        folder: 'workspace/rrule',
        agent: 'codex',
        paused: false,
      },
    ],
    automations: [
      makeAutomation('rrule-daily-default', 'RRULE Daily Interval1', 'FREQ=DAILY;INTERVAL=1'),
      makeAutomation(
        'rrule-weekdays-default',
        'RRULE Weekdays Interval1',
        'FREQ=WEEKLY;INTERVAL=1;BYDAY=MO,TU,WE,TH,FR',
      ),
      makeAutomation('rrule-weekly-mo', 'RRULE Weekly MO', 'FREQ=WEEKLY;BYDAY=MO'),
      makeAutomation('rrule-hourly-default', 'RRULE Hourly Interval1', 'FREQ=HOURLY;INTERVAL=1'),
      makeAutomation(
        'rrule-daily-weekdays',
        'RRULE Daily Weekdays',
        'FREQ=DAILY;BYDAY=MO,TU,WE,TH,FR',
      ),
      makeAutomation(
        'rrule-daily-multi-hour',
        'RRULE Daily Multi BYHOUR',
        'FREQ=DAILY;BYHOUR=9,18',
      ),
      makeAutomation(
        'rrule-hourly-multi-minute',
        'RRULE Hourly Multi BYMINUTE',
        'FREQ=HOURLY;BYMINUTE=5,35',
      ),
      makeAutomation(
        'rrule-hourly-byhour',
        'RRULE Hourly BYHOUR',
        'FREQ=HOURLY;BYHOUR=10;BYMINUTE=0',
      ),
      makeAutomation(
        'rrule-weekly-interval2',
        'RRULE Weekly Interval2',
        'FREQ=WEEKLY;INTERVAL=2;BYDAY=MO',
      ),
      makeAutomation('rrule-yearly', 'RRULE Yearly', 'FREQ=YEARLY;BYHOUR=9'),
      makeAutomation(
        'rrule-until',
        'RRULE Daily Until',
        'FREQ=DAILY;UNTIL=20270101T000000Z',
      ),
      makeAutomation('rrule-weekend', 'RRULE Weekend', 'FREQ=WEEKLY;BYDAY=SA,SU'),
      makeAutomation('rrule-seconds', 'RRULE Seconds Frequency', 'FREQ=SECONDLY'),
      makeAutomation('rrule-missing-freq', 'RRULE Missing Frequency', 'BYHOUR=9'),
      makeAutomation(
        'rrule-count-until',
        'RRULE Count And Until',
        'FREQ=DAILY;COUNT=2;UNTIL=20270101T000000Z',
      ),
      makeAutomation(
        'rrule-invalid-day',
        'RRULE Invalid Day',
        'FREQ=WEEKLY;BYDAY=XX',
      ),
      makeAutomation(
        'rrule-remote-host',
        'RRULE Remote Host',
        'FREQ=DAILY;BYHOUR=9;BYMINUTE=0',
        { repoId: 'rrule-repo-id', hostId: 'ssh-remote-1' },
      ),
    ],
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

  const botCreated = dataOf(
    await post(
      '/api/v1/studio/profiles',
      {
        kind: 'bot',
        name: 'RRULE Bot',
        bio: 'Pre-created enabled bot for Orca RRULE import tests',
        enabled: true,
      },
      'orca-rrule-bot-1',
    ),
  )
  const botId = botCreated.item.id as string
  assert.equal(botCreated.item.enabled, true)

  const detected = dataOf(await get('/api/v1/studio/import/orca'))
  const findAutomation = (name: string) =>
    detected.automations.find((item: any) => item.name === name)

  const expectedSupported: Array<{
    name: string
    schedule: string
    at: string
    weekday: number | null
    rrule?: string
  }> = [
    { name: 'RRULE Daily Interval1', schedule: 'daily', at: '09:00', weekday: null },
    { name: 'RRULE Weekdays Interval1', schedule: 'weekdays', at: '09:00', weekday: null },
    { name: 'RRULE Weekly MO', schedule: 'weekly', at: '09:00', weekday: 1 },
    { name: 'RRULE Hourly Interval1', schedule: 'hourly', at: '00:00', weekday: null },
    { name: 'RRULE Daily Weekdays', schedule: 'weekdays', at: '09:00', weekday: null },
    {
      name: 'RRULE Daily Multi BYHOUR',
      schedule: 'custom',
      at: '09:00',
      weekday: null,
      rrule: 'FREQ=DAILY;BYHOUR=9,18',
    },
    {
      name: 'RRULE Hourly Multi BYMINUTE',
      schedule: 'custom',
      at: '00:00',
      weekday: null,
      rrule: 'FREQ=HOURLY;BYMINUTE=5,35',
    },
    {
      name: 'RRULE Hourly BYHOUR',
      schedule: 'custom',
      at: '10:00',
      weekday: null,
      rrule: 'FREQ=HOURLY;BYHOUR=10;BYMINUTE=0',
    },
    {
      name: 'RRULE Weekly Interval2',
      schedule: 'custom',
      at: '09:00',
      weekday: null,
      rrule: 'FREQ=WEEKLY;INTERVAL=2;BYDAY=MO',
    },
    {
      name: 'RRULE Yearly',
      schedule: 'custom',
      at: '09:00',
      weekday: null,
      rrule: 'FREQ=YEARLY;BYHOUR=9',
    },
    {
      name: 'RRULE Daily Until',
      schedule: 'custom',
      at: '09:00',
      weekday: null,
      rrule: 'FREQ=DAILY;UNTIL=20270101T000000Z',
    },
    {
      name: 'RRULE Weekend',
      schedule: 'custom',
      at: '09:00',
      weekday: null,
      rrule: 'FREQ=WEEKLY;BYDAY=SA,SU',
    },
  ]
  for (const expected of expectedSupported) {
    const item = findAutomation(expected.name)
    assert.ok(item, `missing automation ${expected.name}`)
    assert.equal(item.schedule, expected.schedule, expected.name)
    assert.equal(item.at, expected.at, expected.name)
    assert.equal(item.weekday, expected.weekday, expected.name)
    assert.equal(item.eligible, true, `${expected.name}: ${item.reason ?? ''}`)
    assert.equal(item.ownerId, botId, expected.name)
    assert.equal(item.ownerVersion, 1, expected.name)
  }

  const expectedUnsupported: Array<{ name: string; pattern: RegExp; schedule: string | null }> = [
    { name: 'RRULE Seconds Frequency', pattern: /不支持的 rrule 频率/, schedule: null },
    { name: 'RRULE Missing Frequency', pattern: /缺少 FREQ/, schedule: null },
    { name: 'RRULE Count And Until', pattern: /COUNT 与 UNTIL/, schedule: null },
    { name: 'RRULE Invalid Day', pattern: /BYDAY/, schedule: null },
    { name: 'RRULE Remote Host', pattern: /远程主机/, schedule: 'daily' },
  ]
  for (const expected of expectedUnsupported) {
    const item = findAutomation(expected.name)
    assert.ok(item, `missing automation ${expected.name}`)
    assert.equal(item.eligible, false, expected.name)
    assert.match(String(item.reason), expected.pattern, expected.name)
    assert.equal(item.schedule, expected.schedule, expected.name)
  }

  const projectCandidate = detected.projects.find((item: any) => item.name === 'RRULE Repo')
  assert.ok(projectCandidate)
  const supportedCandidates = expectedSupported.map((expected) => findAutomation(expected.name))
  const importResponse = await post(
    '/api/v1/studio/import/orca',
    {
      projects: [{ id: projectCandidate.id }],
      automations: supportedCandidates.map((item: any) => ({ id: item.id })),
    },
    'orca-rrule-import-1',
  )
  const imported = dataOf(importResponse)
  assert.equal(imported.results.length, supportedCandidates.length + 1)
  assert.deepEqual(
    imported.results.map((item: any) => item.status),
    Array(supportedCandidates.length + 1).fill('imported'),
  )

  const db = instance.services.db
  const rows = db
    .prepare('SELECT * FROM studio_automations ORDER BY name ASC')
    .all() as Array<Record<string, unknown>>
  assert.equal(rows.length, expectedSupported.length)
  for (const expected of expectedSupported) {
    const row = rows.find((entry) => entry.name === expected.name)
    assert.ok(row, `missing imported automation row ${expected.name}`)
    assert.equal(row.schedule, expected.schedule, expected.name)
    assert.equal(row.at_time, expected.at, expected.name)
    assert.equal(row.weekday, expected.weekday, expected.name)
    if (expected.schedule === 'custom') {
      assert.equal(row.rrule, expected.rrule, expected.name)
      assert.ok(typeof row.dtstart === 'string' && row.dtstart.length > 0, expected.name)
    }
    assert.equal(Number(row.enabled), 0, expected.name)
    assert.deepEqual(JSON.parse(String(row.owner_json)), {
      kind: 'bot',
      id: botId,
      version: 1,
    })
  }

  const rejectedNames = [...expectedUnsupported.map((item) => item.name)]
  const rejectedResponse = await post(
    '/api/v1/studio/import/orca',
    {
      automations: rejectedNames.map((name) => ({
        id: findAutomation(name).id,
      })),
    },
    'orca-rrule-import-rejected-1',
  )
  const rejected = dataOf(rejectedResponse)
  assert.equal(rejected.results.length, rejectedNames.length)
  assert.deepEqual(
    rejected.results.map((item: any) => item.status),
    Array(rejectedNames.length).fill('failed'),
  )
  assert.match(String(rejected.results[0].message), /不支持的 rrule 频率/)
  assert.match(String(rejected.results[rejectedNames.length - 1].message), /远程主机/)
  assert.equal(
    Number(db.prepare('SELECT COUNT(*) AS count FROM studio_automations').get()!.count),
    expectedSupported.length,
  )
  assert.ok(fs.existsSync(profilePath))
})
