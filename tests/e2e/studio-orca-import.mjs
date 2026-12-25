// Deterministic browser E2E for one-click Orca configuration import.
// Starts the real built Studio page and real backend with an isolated home and
// data directory, then creates synthetic local Orca profile-state/OpenCode files.
//
// Run after `npm run build`:
//   node tests/e2e/studio-orca-import.mjs
import assert from 'node:assert/strict'
import { mkdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import {
  apiFactory,
  launchBrowser,
  makeRepo,
  makeRoot,
  ok,
  startRelay,
  stopRelay,
} from '../ui/lib/harness.mjs'

const SECRET = 'sk-e2e-orca-secret-should-never-leak'
const PROJECT_NAME = 'Orca E2E Repo'
const PROJECT_CODE = 'ORCA_E2E'
const PROVIDER_NAME = 'Orca E2E Provider'

function createOrcaProfile(appDataDir, repoPath, plainFolder) {
  const dir = join(appDataDir, 'orca', 'profiles', 'local-default')
  mkdirSync(dir, { recursive: true })
  const dbPath = join(dir, 'profile-state.db')
  const db = new DatabaseSync(dbPath)
  try {
    db.exec('CREATE TABLE profile_state_documents(domain TEXT PRIMARY KEY, payload TEXT NOT NULL)')
    const insert = db.prepare('INSERT INTO profile_state_documents(domain, payload) VALUES (?, ?)')
    const setups = [
      {
        id: 'setup-e2e-repo',
        projectId: 'project-e2e-repo',
        hostId: 'local',
        repoId: 'repo-e2e-repo',
        path: repoPath,
        displayName: PROJECT_NAME,
        kind: 'git',
      },
      {
        id: 'setup-e2e-folder',
        projectId: 'project-e2e-folder',
        hostId: 'local',
        repoId: 'repo-e2e-folder',
        path: plainFolder,
        displayName: 'Orca Plain Folder',
        kind: 'folder',
      },
    ]
    const repos = setups.map((item) => ({
      id: item.repoId,
      path: item.path,
      displayName: item.displayName,
      kind: item.kind,
    }))
    insert.run('projectHostSetups', JSON.stringify(setups))
    insert.run('repos', JSON.stringify(repos))
    insert.run('projects', JSON.stringify(setups.map((item) => ({
      id: item.projectId,
      displayName: item.displayName,
      kind: item.kind,
      sourceRepoIds: [item.repoId],
    }))))
  } finally {
    db.close()
  }
  return dbPath
}

function createOpencodeConfig(homeDir) {
  const dir = join(homeDir, '.config', 'opencode')
  mkdirSync(dir, { recursive: true })
  const configPath = join(dir, 'opencode.json')
  writeFileSync(
    configPath,
    `${JSON.stringify(
      {
        model: 'magpie/e2e-vision-model',
        providers: {
          magpie: {
            name: PROVIDER_NAME,
            package: 'aisdk:@ai-sdk/openai-compatible',
            settings: {
              apiKey: SECRET,
              baseURL: 'http://127.0.0.1:3425/v1/',
            },
          },
          unsupported: {
            name: 'Unsupported Anthropic',
            package: '@ai-sdk/anthropic',
            settings: { baseURL: 'https://api.anthropic.test/v1', apiKey: 'x' },
          },
        },
      },
      null,
      2,
    )}\n`,
    'utf8',
  )
  return configPath
}

async function run() {
  const root = makeRoot()
  const repoPath = makeRepo(root, 'orca-alpha')
  const plainFolder = join(root, 'plain-folder')
  mkdirSync(plainFolder, { recursive: true })
  const appDataDir = join(root, 'home', 'AppData', 'Roaming')
  const homeDir = join(root, 'home')
  const profilePath = createOrcaProfile(appDataDir, repoPath, plainFolder)
  const configPath = createOpencodeConfig(homeDir)
  const shotsDir = join(root, 'shots')
  mkdirSync(shotsDir, { recursive: true })
  const server = await startRelay({ root })
  const api = apiFactory(server)
  const browser = await launchBrowser()
  const context = await browser.newContext({ viewport: { width: 1440, height: 960 } })
  const page = await context.newPage()
  page.setDefaultTimeout(30000)
  const pageErrors = []
  const consoleErrors = []
  const httpErrors = []
  page.on('pageerror', (error) => pageErrors.push(String(error)))
  page.on('console', (message) => {
    if (message.type() === 'error' && !/Failed to load resource/i.test(message.text())) {
      consoleErrors.push(message.text())
    }
  })
  page.on('response', (response) => {
    if (response.status() >= 400) httpErrors.push(`${response.status()} ${response.url()}`)
  })
  try {
    // 1. Open settings -> Orca import and inspect detected candidates.
    await page.goto(`${server.baseUrl}/#/`, { waitUntil: 'domcontentloaded' })
    await page.locator('#hNav').getByRole('button', { name: /设置/ }).click()
    const settings = page.locator('dialog#panel.preferences[open]')
    await settings.waitFor({ state: 'visible' })
    await settings.getByRole('button', { name: '从 Orca 导入' }).click()
    const pageRoot = page.locator('#prefContent[data-page="orca-import"]')
    await pageRoot.waitFor({ state: 'visible' })
    const importRoot = pageRoot.locator('.studio-orca-import')
    await importRoot.waitFor({ state: 'visible' })
    await page.waitForFunction(() =>
      document.querySelector('.studio-orca-import__summary')?.textContent?.includes('1 个可导入项目'),
    )
    const bodyText = await page.locator('body').innerText()
    assert.ok(bodyText.includes('发现 1 个可导入项目、1 个可导入供应商'), bodyText.slice(0, 800))
    assert.ok(bodyText.includes(PROJECT_NAME))
    assert.ok(bodyText.includes(repoPath))
    assert.ok(bodyText.includes(PROVIDER_NAME))
    assert.ok(bodyText.includes('MATRIX_STUDIO_KEY_MAGPIE'))
    assert.ok(bodyText.includes('e2e-vision-model'))
    assert.ok(!bodyText.includes(SECRET), 'plaintext OpenCode secret must never reach the UI')

    const projectRow = importRoot.locator(`[data-orca-project]`).filter({ hasText: PROJECT_NAME })
    const providerRow = importRoot.locator('[data-orca-provider="magpie"]')
    await projectRow.waitFor({ state: 'visible' })
    await providerRow.waitFor({ state: 'visible' })
    assert.equal(await projectRow.locator('input[type="checkbox"]').isChecked(), true)
    assert.equal(await providerRow.locator('input[type="checkbox"]').isChecked(), true)
    const plainRow = importRoot.locator('[data-orca-project]').filter({ hasText: 'Orca Plain Folder' })
    assert.equal(await plainRow.locator('input[type="checkbox"]').isDisabled(), true)
    const unsupportedRow = importRoot.locator('[data-orca-provider="unsupported"]')
    assert.equal(await unsupportedRow.locator('input[type="checkbox"]').isDisabled(), true)
    await page.screenshot({ path: join(shotsDir, '01-orca-import-detected-dark-1440.png') })

    // 2. Edit the generated project code and import both selected items.
    const codeInput = projectRow.locator('input[aria-label^="项目 code"]')
    await codeInput.fill(PROJECT_CODE)
    await importRoot.getByRole('button', { name: '导入所选配置' }).click()
    await importRoot.locator('.studio-orca-import__results').waitFor({ state: 'visible' })
    await page.waitForFunction(() =>
      document.querySelectorAll('.studio-orca-import__result-row[data-import-status="imported"]').length === 2,
    )
    const resultText = await importRoot.locator('.studio-orca-import__results').innerText()
    assert.ok(resultText.includes(PROJECT_CODE), resultText)
    assert.ok(resultText.includes('已导入'), resultText)
    assert.ok(resultText.includes('MATRIX_STUDIO_KEY_MAGPIE'), resultText)
    assert.ok(resultText.includes('e2e-vision-model'), resultText)

    // 3. Verify real backend state and secret hygiene.
    const projects = ok(await api('GET', '/projects'), 'list projects').items
    const importedProject = projects.find((item) => item.code === PROJECT_CODE)
    assert.ok(importedProject, `missing imported project ${PROJECT_CODE}`)
    assert.equal(importedProject.name, PROJECT_NAME)
    const providers = ok(await api('GET', '/studio/providers'), 'list providers').items
    const importedProvider = providers.find((item) => item.name === PROVIDER_NAME)
    assert.ok(importedProvider, `missing imported provider ${PROVIDER_NAME}`)
    assert.equal(importedProvider.protocol, 'openai-compatible')
    assert.equal(importedProvider.credentialState, 'missing')
    assert.ok(!JSON.stringify(providers).includes(SECRET))

    // 4. The refreshed detection marks imported candidates as existing and keeps results.
    await page.waitForFunction((code) => {
      const project = Array.from(document.querySelectorAll('[data-orca-project]')).find((node) =>
        node.textContent?.includes('Orca E2E Repo'),
      )
      const provider = document.querySelector('[data-orca-provider="magpie"]')
      return (
        project?.textContent?.includes(code) &&
        project?.querySelector('input[type="checkbox"]')?.disabled === true &&
        provider?.textContent?.includes('已存在') &&
        provider?.querySelector('input[type="checkbox"]')?.disabled === true
      )
    }, PROJECT_CODE)
    const afterText = await page.locator('body').innerText()
    assert.ok(!afterText.includes(SECRET), 'plaintext secret must not appear after import')

    assert.deepEqual(pageErrors, [], `page errors: ${pageErrors.join('\n')}`)
    assert.deepEqual(consoleErrors, [], `console errors: ${consoleErrors.join('\n')}`)
    assert.deepEqual(httpErrors, [], `unexpected HTTP errors: ${httpErrors.join('\n')}`)

    console.log(
      'STUDIO ORCA IMPORT E2E PASS',
      JSON.stringify({
        projectId: importedProject.id,
        projectCode: importedProject.code,
        providerId: importedProvider.id,
        providerCredentialState: importedProvider.credentialState,
        screenshots: [join(shotsDir, '01-orca-import-detected-dark-1440.png')],
        fixtureSources: { profilePath, configPath },
        root,
      }),
    )
  } catch (error) {
    console.error('[studio-orca-import-e2e] failure:', error)
    try {
      await page.screenshot({ path: join(shotsDir, 'failure.png') })
      console.error('[studio-orca-import-e2e] page text:', (await page.locator('body').innerText()).slice(-2500))
    } catch {}
    throw error
  } finally {
    await context.close().catch(() => {})
    await browser.close().catch(() => {})
    await stopRelay(server.child).catch(() => {})
  }
}

await run()
