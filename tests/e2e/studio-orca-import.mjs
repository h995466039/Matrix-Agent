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

const SECRET = '{{SECRET_1c8kz0pa}}'
const MCP_ENV_SECRET = '{{SECRET_9m2qx7vd}}'
const SSH_PASSWORD_SECRET = '{{SECRET_4t6rw1ns}}'
const PROJECT_NAME = 'Orca E2E Repo'
const PROJECT_CODE = 'ORCA_E2E'
const PROVIDER_NAME = 'Orca E2E Provider'
const SSH_NAME = 'Orca E2E SSH'
const SKILL_KEY = 'e2e-orca-skill'
const SKILL_NAME = 'E2E Orca Skill'
const BOT_NAME = 'Orca E2E Bot'
const AUTOMATION_NAME = 'Orca E2E Automation'

function createOrcaProfile(appDataDir, repoPath, plainFolder, keyPath) {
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
    insert.run('sshTargets', JSON.stringify([
      {
        id: 'ssh-e2e',
        label: SSH_NAME,
        configHost: 'e2e-host',
        host: '192.0.2.50',
        port: 2202,
        username: 'e2e',
        identityFile: keyPath,
        identitiesOnly: true,
        password: SSH_PASSWORD_SECRET,
      },
    ]))
    insert.run('bots', JSON.stringify([
      {
        id: 'bot-e2e',
        name: BOT_NAME,
        hostId: 'local',
        folder: 'e2e-folder',
        agent: 'codex',
        paused: false,
      },
    ]))
    insert.run('automations', JSON.stringify([
      {
        id: 'auto-e2e',
        name: AUTOMATION_NAME,
        prompt: 'E2E automation prompt',
        agentId: 'codex',
        projectId: 'project-e2e-repo',
        runContext: { repoId: 'repo-e2e-repo', hostId: 'local' },
        rrule: 'FREQ=DAILY;BYHOUR=10;BYMINUTE=15',
        timezone: 'UTC',
        enabled: true,
        precheck: { command: 'git status --short' },
      },
    ]))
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
        mcp: {
          'e2e-mcp': {
            type: 'local',
            command: ['node', 'e2e-mcp.js'],
            environment: { E2E_MCP_SECRET: MCP_ENV_SECRET },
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

function createSkillFiles(appDataDir) {
  const validDir = join(appDataDir, 'orca', 'skills', SKILL_KEY)
  mkdirSync(validDir, { recursive: true })
  const validPath = join(validDir, 'SKILL.md')
  writeFileSync(
    validPath,
    [
      '---',
      `name: ${SKILL_KEY}`,
      `title: ${SKILL_NAME}`,
      'description: E2E imported Orca skill',
      '---',
      '',
      '# E2E Orca Skill',
      '',
      'Keep the verification concise.',
      '',
    ].join('\n'),
    'utf8',
  )
  const badDir = join(appDataDir, 'orca', 'skills', 'e2e-bad-skill')
  mkdirSync(badDir, { recursive: true })
  writeFileSync(join(badDir, 'SKILL.md'), 'missing frontmatter', 'utf8')
  return { validPath, badDir }
}

async function run() {
  const root = makeRoot()
  const repoPath = makeRepo(root, 'orca-alpha')
  const plainFolder = join(root, 'plain-folder')
  mkdirSync(plainFolder, { recursive: true })
  const homeDir = join(root, 'home')
  const appDataDir = join(homeDir, 'AppData', 'Roaming')
  const sshDir = join(homeDir, '.ssh')
  mkdirSync(sshDir, { recursive: true })
  const keyPath = join(sshDir, 'id_e2e_ed25519')
  writeFileSync(keyPath, 'e2e-private-key-material', 'utf8')
  const profilePath = createOrcaProfile(appDataDir, repoPath, plainFolder, keyPath)
  const configPath = createOpencodeConfig(homeDir)
  const { validPath: skillPath, badDir: badSkillDir } = createSkillFiles(appDataDir)
  const shotsDir = join(root, 'shots')
  mkdirSync(shotsDir, { recursive: true })
  const server = await startRelay({ root })
  const api = apiFactory(server)
  const browser = await launchBrowser()
  const context = await browser.newContext({
    viewport: { width: 1440, height: 1200 },
    permissions: ['clipboard-read', 'clipboard-write'],
  })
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
      document.querySelector('.studio-orca-import__summary')?.textContent?.includes(
        '发现 6 项可导入候选',
      ),
    )
    const bodyText = await page.locator('body').innerText()
    assert.match(bodyText, /发现 6 项可导入候选/)
    assert.match(bodyText, /MCP、Bot 与自动化默认停用/)
    assert.ok(bodyText.includes(PROJECT_NAME))
    assert.ok(bodyText.includes(repoPath))
    assert.ok(bodyText.includes(PROVIDER_NAME))
    assert.ok(bodyText.includes('MATRIX_STUDIO_KEY_MAGPIE'))
    assert.ok(bodyText.includes('e2e-vision-model'))
    assert.ok(bodyText.includes('e2e-mcp'))
    assert.ok(bodyText.includes(SSH_NAME))
    assert.ok(bodyText.includes(SKILL_NAME))
    assert.ok(bodyText.includes(BOT_NAME))
    assert.ok(bodyText.includes(AUTOMATION_NAME))
    assert.ok(bodyText.includes('默认停用'))
    assert.ok(!bodyText.includes(SECRET), 'plaintext OpenCode secret must never reach the UI')
    assert.ok(!bodyText.includes(MCP_ENV_SECRET), 'plaintext MCP env secret must never reach the UI')
    assert.ok(
      !bodyText.includes(SSH_PASSWORD_SECRET),
      'plaintext SSH password must never reach the UI',
    )

    const projectRow = importRoot.locator(`[data-orca-project]`).filter({ hasText: PROJECT_NAME })
    const providerRow = importRoot.locator('[data-orca-provider="magpie"]')
    const mcpRow = importRoot.locator('[data-orca-mcp="e2e-mcp"]')
    const sshRow = importRoot.locator('[data-orca-ssh]').filter({ hasText: SSH_NAME })
    const skillRow = importRoot.locator(`[data-orca-skill="${SKILL_KEY}"]`)
    const badSkillRow = importRoot.locator('[data-orca-skill]').filter({ hasText: '格式无效' })
    const botRow = importRoot.locator('[data-orca-bot]').filter({ hasText: BOT_NAME })
    const automationRow = importRoot
      .locator('[data-orca-automation]')
      .filter({ hasText: AUTOMATION_NAME })
    await projectRow.waitFor({ state: 'visible' })
    await providerRow.waitFor({ state: 'visible' })
    await mcpRow.waitFor({ state: 'visible' })
    await sshRow.waitFor({ state: 'visible' })
    await skillRow.waitFor({ state: 'visible' })
    await botRow.waitFor({ state: 'visible' })
    await automationRow.waitFor({ state: 'visible' })
    assert.equal(await projectRow.locator('input[type="checkbox"]').isChecked(), true)
    assert.equal(await providerRow.locator('input[type="checkbox"]').isChecked(), true)
    assert.equal(await mcpRow.locator('input[type="checkbox"]').isChecked(), true)
    assert.equal(await sshRow.locator('input[type="checkbox"]').isChecked(), true)
    assert.equal(await skillRow.locator('input[type="checkbox"]').isChecked(), true)
    assert.equal(await botRow.locator('input[type="checkbox"]').isChecked(), true)
    assert.equal(await automationRow.locator('input[type="checkbox"]').isDisabled(), true)
    assert.equal(await badSkillRow.locator('input[type="checkbox"]').isDisabled(), true)
    const plainRow = importRoot.locator('[data-orca-project]').filter({ hasText: 'Orca Plain Folder' })
    assert.equal(await plainRow.locator('input[type="checkbox"]').isDisabled(), true)
    const unsupportedRow = importRoot.locator('[data-orca-provider="unsupported"]')
    assert.equal(await unsupportedRow.locator('input[type="checkbox"]').isDisabled(), true)
    await page.screenshot({ path: join(shotsDir, '01-orca-import-detected-dark-1440.png') })

    // 2. Inspect the generated project code, verify copy/expand behavior,
    // rescan without losing selection/code, then import all eligible items.
    const codeInput = projectRow.locator('input[aria-label^="项目代号"]')
    let suggestedCode = await codeInput.inputValue()
    if (suggestedCode.length <= 12) {
      suggestedCode = 'ORCA_ALPHA_LONG_PROJECT_CODE'
      await codeInput.fill(suggestedCode)
      await codeInput.blur()
    }
    assert.ok(suggestedCode.length > 12, `expected a long suggested code: ${suggestedCode}`)
    await projectRow.getByRole('button', { name: '查看完整', exact: true }).click()
    assert.equal(await projectRow.locator('.studio-orca-import__code-full').innerText(), suggestedCode)
    await projectRow.getByRole('button', { name: '复制', exact: true }).click()
    await projectRow.getByRole('button', { name: '已复制', exact: true }).waitFor()
    assert.equal(await page.evaluate(() => navigator.clipboard.readText()), suggestedCode)
    await projectRow.getByRole('button', { name: '收起', exact: true }).click()
    await codeInput.fill(PROJECT_CODE)

    const importAction = importRoot.locator('.studio-orca-import__actions .btn.primary')
    assert.match(await importAction.innerText(), /导入 6 项/)
    await sshRow.locator('input[type="checkbox"]').uncheck()
    assert.match(await importAction.innerText(), /导入 5 项/)
    assert.match(await importRoot.locator('.studio-orca-import__actions').innerText(), /已选 5\/6/)

    await page.setViewportSize({ width: 1024, height: 680 })
    await page.locator('.prefs-main').evaluate((node) => {
      node.scrollTop = 0
    })
    await page.waitForTimeout(100)
    const stickyActions = await importAction.evaluate((button) => {
      const actions = button.closest('.studio-orca-import__actions')?.getBoundingClientRect()
      return actions
        ? { top: actions.top, bottom: actions.bottom, viewportHeight: window.innerHeight }
        : null
    })
    assert.ok(
      stickyActions &&
        stickyActions.top >= 0 &&
        stickyActions.bottom <= stickyActions.viewportHeight + 1,
      `Orca import count/actions should stay visible at 680px: ${JSON.stringify(stickyActions)}`,
    )
    await page.setViewportSize({ width: 1440, height: 1200 })

    await importRoot
      .locator('.studio-orca-import__summary')
      .getByRole('button', { name: '重新扫描 Orca 配置' })
      .click()
    const summaryRescan = importRoot
      .locator('.studio-orca-import__summary .studio-orca-import__rescan-status')
    await summaryRescan.waitFor({ state: 'visible' })
    assert.match(await summaryRescan.innerText(), /已更新/)
    await summaryRescan.click()
    await importRoot
      .locator('.studio-orca-import__rescan-detail')
      .filter({ hasText: '当前有 6 项可导入候选' })
      .waitFor({ state: 'visible' })
    assert.equal(await codeInput.inputValue(), PROJECT_CODE)
    assert.equal(await sshRow.locator('input[type="checkbox"]').isChecked(), false)
    assert.match(await importAction.innerText(), /导入 5 项/)
    await sshRow.locator('input[type="checkbox"]').check()
    assert.match(await importAction.innerText(), /导入 6 项/)

    await importAction.click()
    await importRoot.locator('.studio-orca-import__results').waitFor({ state: 'visible' })
    await page.waitForFunction(() =>
      document.querySelectorAll('.studio-orca-import__result-row[data-import-status="imported"]').length === 6,
    )
    const resultsHeadText = await importRoot.locator('.studio-orca-import__results-head').innerText()
    assert.ok(resultsHeadText.includes('已导入 6 项'), resultsHeadText)
    assert.ok(resultsHeadText.includes('需处理 2 项'), resultsHeadText)
    const resultsPlacement = await importRoot.evaluate((root) => {
      const results = root.querySelector('.studio-orca-import__results')?.getBoundingClientRect()
      const firstCandidate = root
        .querySelector('.studio-orca-import__section')
        ?.getBoundingClientRect()
      return {
        resultsTop: results?.top ?? Number.POSITIVE_INFINITY,
        resultsBottom: results?.bottom ?? Number.POSITIVE_INFINITY,
        firstCandidateTop: firstCandidate?.top ?? Number.NEGATIVE_INFINITY,
        viewportHeight: innerHeight,
      }
    })
    assert.ok(
      resultsPlacement.resultsTop >= 0 &&
        resultsPlacement.resultsTop < resultsPlacement.viewportHeight &&
        resultsPlacement.resultsTop < resultsPlacement.firstCandidateTop,
      `import results should lead the candidate list in the viewport: ${JSON.stringify(resultsPlacement)}`,
    )
    const attentionGroup = importRoot.locator('.studio-orca-import__result-group')
    assert.equal(await attentionGroup.locator('.studio-orca-import__result-row').count(), 2)
    assert.equal(
      await attentionGroup
        .locator('.studio-orca-import__result-row[data-import-credential="missing"]')
        .count(),
      2,
    )
    const successDetails = importRoot.locator('.studio-orca-import__successes')
    await successDetails.waitFor({ state: 'attached' })
    assert.equal(await successDetails.evaluate((node) => node.open), false)
    assert.equal(await successDetails.locator('.studio-orca-import__result-row').count(), 4)
    await successDetails.locator('summary').click()
    const resultText = await importRoot.locator('.studio-orca-import__results').innerText()
    assert.ok(resultText.includes(PROJECT_CODE), resultText)
    assert.ok(resultText.includes('已导入'), resultText)
    assert.ok(resultText.includes('MATRIX_STUDIO_KEY_MAGPIE'), resultText)
    assert.ok(resultText.includes('e2e-vision-model'), resultText)
    assert.ok(resultText.includes('MCP 服务'), resultText)
    assert.ok(resultText.includes('SSH 主机'), resultText)
    assert.ok(resultText.includes('技能'), resultText)
    assert.ok(resultText.includes('Bot'), resultText)
    assert.ok(!resultText.includes(SECRET), 'plaintext secret must not appear in results')
    assert.ok(!resultText.includes(MCP_ENV_SECRET), 'MCP env secret must not appear in results')
    assert.ok(!resultText.includes(SSH_PASSWORD_SECRET), 'SSH password must not appear in results')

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

    const mcpServers = ok(await api('GET', '/studio/mcp-servers'), 'list mcp servers').items
    const importedMcp = mcpServers.find((item) => item.name === 'e2e-mcp')
    assert.ok(importedMcp, 'missing imported MCP server e2e-mcp')
    assert.equal(importedMcp.transport, 'stdio')
    assert.equal(importedMcp.enabled, false)
    assert.equal(importedMcp.command, 'node')
    assert.deepEqual(importedMcp.args, ['e2e-mcp.js'])
    assert.ok(!JSON.stringify(mcpServers).includes(MCP_ENV_SECRET))

    const sshHosts = ok(await api('GET', '/studio/ssh-hosts'), 'list ssh hosts').items
    const importedSsh = sshHosts.find((item) => item.name === SSH_NAME)
    assert.ok(importedSsh, `missing imported SSH host ${SSH_NAME}`)
    assert.equal(importedSsh.auth, 'key')
    assert.equal(importedSsh.credentialConfigured, true)
    assert.equal(importedSsh.address, '192.0.2.50')
    assert.equal(importedSsh.port, 2202)
    assert.ok(!JSON.stringify(sshHosts).includes(SSH_PASSWORD_SECRET))

    const skillsList = ok(await api('GET', '/studio/skills'), 'list skills').items
    const importedSkill = skillsList.find((item) => item.key === SKILL_KEY)
    assert.ok(importedSkill, `missing imported skill ${SKILL_KEY}`)
    assert.equal(importedSkill.origin, 'import')
    assert.equal(importedSkill.enabled, true)

    const profiles = ok(await api('GET', '/studio/profiles'), 'list profiles').items
    const importedBot = profiles.find((item) => item.kind === 'bot' && item.name === BOT_NAME)
    assert.ok(importedBot, `missing imported bot ${BOT_NAME}`)
    assert.equal(importedBot.enabled, false)
    assert.ok(importedBot.bio.includes('Orca'))
    assert.ok(importedBot.bio.includes('codex'))

    const automations = ok(await api('GET', '/studio/automations'), 'list automations').items
    assert.equal(automations.length, 0)

    // 4. The refreshed detection marks imported candidates as existing and keeps results.
    await page.waitForFunction((name) => {
      const project = Array.from(document.querySelectorAll('[data-orca-project]')).find((node) =>
        node.textContent?.includes('Orca E2E Repo'),
      )
      const provider = document.querySelector('[data-orca-provider="magpie"]')
      const mcp = document.querySelector('[data-orca-mcp="e2e-mcp"]')
      const ssh = Array.from(document.querySelectorAll('[data-orca-ssh]')).find((node) =>
        node.textContent?.includes(name),
      )
      const skill = document.querySelector('[data-orca-skill="e2e-orca-skill"]')
      const bot = Array.from(document.querySelectorAll('[data-orca-bot]')).find((node) =>
        node.textContent?.includes('Orca E2E Bot'),
      )
      return (
        project?.textContent?.includes('ORCA_E2E') &&
        project?.querySelector('input[type="checkbox"]')?.disabled === true &&
        provider?.textContent?.includes('已存在') &&
        provider?.querySelector('input[type="checkbox"]')?.disabled === true &&
        mcp?.textContent?.includes('已存在') &&
        mcp?.querySelector('input[type="checkbox"]')?.disabled === true &&
        ssh?.textContent?.includes('已存在') &&
        ssh?.querySelector('input[type="checkbox"]')?.disabled === true &&
        skill?.textContent?.includes('已存在') &&
        skill?.querySelector('input[type="checkbox"]')?.disabled === true &&
        bot?.textContent?.includes('已存在') &&
        bot?.querySelector('input[type="checkbox"]')?.disabled === true
      )
    }, SSH_NAME)
    const afterText = await page.locator('body').innerText()
    assert.ok(!afterText.includes(SECRET), 'plaintext secret must not appear after import')
    assert.ok(!afterText.includes(MCP_ENV_SECRET), 'MCP env secret must not appear after import')
    assert.ok(
      !afterText.includes(SSH_PASSWORD_SECRET),
      'SSH password must not appear after import',
    )

    // 5. Post-import follow-up checklist: enable the imported Bot, rescan, import
    // the newly eligible automation, then enable that automation.
    const followUpPanel = importRoot.locator('[data-orca-followup-panel]')
    await followUpPanel.waitFor({ state: 'visible' })
    const followUpTitleText = await followUpPanel.innerText()
    assert.ok(followUpTitleText.includes('导入后操作'), followUpTitleText)
    assert.ok(followUpTitleText.includes('重新扫描'), followUpTitleText)
    const followUpMcp = followUpPanel
      .locator('[data-orca-followup-kind="mcp"]')
      .filter({ hasText: 'e2e-mcp' })
    const followUpBot = followUpPanel
      .locator('[data-orca-followup-kind="bot"]')
      .filter({ hasText: BOT_NAME })
    const followUpSsh = followUpPanel
      .locator('[data-orca-followup-kind="ssh"]')
      .filter({ hasText: SSH_NAME })
    await followUpMcp.waitFor({ state: 'visible' })
    await followUpBot.waitFor({ state: 'visible' })
    await followUpSsh.waitFor({ state: 'visible' })
    assert.equal(await followUpMcp.getAttribute('data-followup-state'), 'idle')
    assert.equal(await followUpBot.getAttribute('data-followup-state'), 'idle')
    assert.equal(await followUpSsh.getAttribute('data-followup-state'), 'idle')
    assert.ok(
      (await followUpSsh.innerText()).includes('测试 SSH 连接'),
      await followUpSsh.innerText(),
    )
    assert.equal(
      await followUpMcp.locator('[data-orca-followup-action="probe-mcp"]').isDisabled(),
      true,
      'probe must wait for explicit MCP enable',
    )
    assert.equal(
      await followUpMcp.locator('[data-orca-followup-action="sync-mcp"]').isDisabled(),
      true,
      'sync must wait for explicit MCP enable',
    )

    await followUpMcp.locator('[data-orca-followup-action="enable-mcp"]').click()
    await page.waitForFunction(() => {
      const row = document.querySelector('[data-orca-followup-kind="mcp"]')
      return row?.getAttribute('data-followup-state') === 'ok'
    })
    const mcpAfterEnable = ok(
      await api('GET', '/studio/mcp-servers'),
      'list mcp servers after enable',
    ).items.find((item) => item.id === importedMcp.id)
    assert.ok(mcpAfterEnable, `missing enabled MCP server ${importedMcp.id}`)
    assert.equal(mcpAfterEnable.enabled, true)
    assert.equal(
      await followUpMcp.locator('[data-orca-followup-action="probe-mcp"]').isDisabled(),
      false,
      'probe should unlock after explicit MCP enable',
    )
    assert.equal(
      await followUpMcp.locator('[data-orca-followup-action="sync-mcp"]').isDisabled(),
      false,
      'sync should unlock after explicit MCP enable',
    )

    const followUpBotText = await followUpBot.innerText()
    assert.ok(followUpBotText.includes(AUTOMATION_NAME), followUpBotText)
    assert.ok(followUpBotText.includes('停用'), followUpBotText)
    for (const label of ['模型', '授权工具', '项目', '配置缺项', '编辑 Bot']) {
      assert.ok(
        followUpBotText.includes(label),
        `Bot follow-up should expose ${label}: ${followUpBotText}`,
      )
    }

    await followUpBot.locator('[data-orca-followup-action="enable-bot"]').click()
    await page.waitForFunction(
      (name) => {
        const row = Array.from(
          document.querySelectorAll('[data-orca-followup-kind="bot"]'),
        ).find((node) => node.textContent?.includes(name))
        return row?.getAttribute('data-followup-state') === 'ok'
      },
      BOT_NAME,
    )
    const profilesAfterBotEnable = ok(
      await api('GET', '/studio/profiles'),
      'list profiles after bot enable',
    ).items
    const enabledBot = profilesAfterBotEnable.find(
      (item) => item.kind === 'bot' && item.name === BOT_NAME,
    )
    assert.ok(enabledBot, `missing enabled bot ${BOT_NAME}`)
    assert.equal(enabledBot.enabled, true)
    const enabledBotFollowUpText = await followUpBot.innerText()
    assert.ok(
      enabledBotFollowUpText.includes('已自动重新扫描'),
      enabledBotFollowUpText,
    )
    assert.ok(
      enabledBotFollowUpText.includes('底部“导入”按钮'),
      `Bot follow-up should point to the current import control: ${enabledBotFollowUpText}`,
    )
    assert.equal(
      (enabledBotFollowUpText.match(/已启用/g) ?? []).length,
      1,
      `enabled Bot row should expose one status only: ${enabledBotFollowUpText}`,
    )
    assert.equal(
      await followUpBot.locator('[data-orca-followup-action="enable-bot"]').count(),
      0,
      'an enabled Bot should replace its enable action with follow-up actions',
    )
    assert.equal(
      await followUpBot.locator('[data-orca-followup-action="edit-bot"]').isVisible(),
      true,
    )

    await page.waitForFunction(() => {
      const summary = document.querySelector('.studio-orca-import__summary')?.textContent ?? ''
      return summary.includes('发现 1 项可导入候选')
    })
    await page.waitForFunction(
      (name) => {
        const row = Array.from(document.querySelectorAll('[data-orca-automation]')).find((node) =>
          node.textContent?.includes(name),
        )
        const checkbox = row?.querySelector('input[type="checkbox"]')
        return Boolean(checkbox && !checkbox.disabled && checkbox.checked)
      },
      AUTOMATION_NAME,
    )
    await page.screenshot({
      path: join(shotsDir, '02-orca-followup-bot-enabled-dark-1440.png'),
    })

    assert.match(await importAction.innerText(), /导入 1 项/)
    await importAction.click()
    await page.waitForFunction(
      (name) => {
        const rows = Array.from(
          document.querySelectorAll('.studio-orca-import__result-row[data-import-status="imported"]'),
        )
        return rows.length === 1 && (rows[0].textContent ?? '').includes(name)
      },
      AUTOMATION_NAME,
    )
    await successDetails.waitFor({ state: 'attached' })
    assert.equal(await successDetails.evaluate((node) => node.open), false)
    assert.equal(await successDetails.locator('.studio-orca-import__result-row').count(), 1)
    await successDetails.locator('summary').click()
    const automationResultText = await successDetails.innerText()
    assert.ok(automationResultText.includes(AUTOMATION_NAME), automationResultText)
    assert.ok(automationResultText.includes('自动化'), automationResultText)
    await page.waitForFunction(
      () => document.querySelectorAll('.studio-orca-import__actions').length === 0,
    )
    assert.equal(
      await importRoot.locator('.studio-orca-import__actions').count(),
      0,
      'zero remaining candidates should hide the sticky import bar',
    )

    const followUpAutomation = importRoot
      .locator('[data-orca-followup-kind="automation"]')
      .filter({ hasText: AUTOMATION_NAME })
    await followUpAutomation.waitFor({ state: 'visible' })
    const followUpAutomationText = await followUpAutomation.innerText()
    for (const label of ['执行 Bot', '项目', '时区', '下次执行', '打开自动化']) {
      assert.ok(
        followUpAutomationText.includes(label),
        `automation follow-up should expose ${label}: ${followUpAutomationText}`,
      )
    }
    assert.ok(followUpAutomationText.includes(BOT_NAME), followUpAutomationText)
    assert.ok(followUpAutomationText.includes(PROJECT_NAME), followUpAutomationText)
    assert.ok(followUpAutomationText.includes('UTC'), followUpAutomationText)
    assert.equal(
      await importRoot.locator('[data-orca-followup-kind="bot"]').count(),
      0,
      'follow-up checklist must refresh with the latest import results',
    )
    await followUpAutomation.locator('[data-orca-followup-action="enable-automation"]').click()
    await page.waitForFunction(
      (name) => {
        const row = Array.from(
          document.querySelectorAll('[data-orca-followup-kind="automation"]'),
        ).find((node) => node.textContent?.includes(name))
        return row?.getAttribute('data-followup-state') === 'ok'
      },
      AUTOMATION_NAME,
    )
    const automationsAfterEnable = ok(
      await api('GET', '/studio/automations'),
      'list automations after enable',
    ).items
    const enabledAutomation = automationsAfterEnable.find((item) => item.name === AUTOMATION_NAME)
    assert.ok(enabledAutomation, `missing imported automation ${AUTOMATION_NAME}`)
    assert.equal(enabledAutomation.enabled, true)
    assert.equal(enabledAutomation.schedule, 'daily')
    assert.equal(enabledAutomation.at, '10:15')
    assert.equal(enabledAutomation.instruction, 'E2E automation prompt')
    const enabledAutomationFollowUpText = await followUpAutomation.innerText()
    assert.ok(
      enabledAutomationFollowUpText.includes(
        '当前卡片已显示执行 Bot、项目、时区与下次执行',
      ),
      enabledAutomationFollowUpText,
    )
    assert.ok(enabledAutomationFollowUpText.includes('全局定时调度'), enabledAutomationFollowUpText)
    assert.ok(
      !enabledAutomationFollowUpText.includes('请核对关联 Bot、项目与触发时间'),
      enabledAutomationFollowUpText,
    )
    assert.equal(
      (enabledAutomationFollowUpText.match(/已启用/g) ?? []).length,
      1,
      `enabled automation row should expose one status only: ${enabledAutomationFollowUpText}`,
    )
    assert.equal(
      await followUpAutomation
        .locator('[data-orca-followup-action="enable-automation"]')
        .count(),
      0,
    )

    await importRoot.locator('[data-orca-followup-panel] [data-orca-followup-action="rescan"]').click()
    const followUpRescanStatus = followUpPanel.locator(
      '.studio-orca-import__rescan-status',
    )
    await followUpRescanStatus.waitFor({ state: 'visible' })
    assert.match(await followUpRescanStatus.innerText(), /已更新/)
    await followUpRescanStatus.click()
    await followUpPanel
      .locator('.studio-orca-import__rescan-detail')
      .filter({ hasText: '当前有 0 项可导入候选' })
      .waitFor({ state: 'visible' })
    assert.match(
      await importRoot.locator('.studio-orca-import__summary').innerText(),
      /已找到配置，但没有新的可导入项/,
    )
    await page.screenshot({
      path: join(shotsDir, '03-orca-automation-enabled-dark-1440.png'),
    })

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
        mcpServerId: importedMcp.id,
        sshHostId: importedSsh.id,
        skillId: importedSkill.id,
        botId: importedBot.id,
        automationId: enabledAutomation.id,
        screenshots: [
          join(shotsDir, '01-orca-import-detected-dark-1440.png'),
          join(shotsDir, '02-orca-followup-bot-enabled-dark-1440.png'),
          join(shotsDir, '03-orca-automation-enabled-dark-1440.png'),
        ],
        fixtureSources: { profilePath, configPath, skillPath, badSkillDir },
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
