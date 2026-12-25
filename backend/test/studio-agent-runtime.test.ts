import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { RelayDatabase } from '../src/db.js'
import { loadEnvironment } from '../src/env.js'
import { ApiError } from '../src/errors.js'
import { StudioEventStore } from '../src/studio/events.js'
import { AgentRuntimeService } from '../src/studio/agent-runtime.js'
import { registerStudioAgentRuntimeRoutes } from '../src/studio/agent-runtime-routes.js'
import { makeTempDir } from './helper.js'
import {
  AGENT_FIXTURES_DIR,
  ECHO_AGENT_SCRIPT,
  PRINT_AGENT_SCRIPT,
  PROBE_AGENT_SCRIPT,
  createMiniApp,
  makeCommandWrapper,
  withEnv,
} from './fixtures/agents/test-support.js'

function createService(
  root: string,
  options: { commandOverrides?: { PI?: string; DSH?: string; OPENCODE?: string } } = {},
) {
  const dataDir = path.join(root, 'data')
  fs.mkdirSync(dataDir, { recursive: true })
  const env = loadEnvironment({
    env: {},
    dataDir,
    databasePath: path.join(dataDir, 'relay.db'),
    worktreesRoot: path.join(dataDir, 'worktrees'),
    allowedWorktreeRoots: [path.join(dataDir, 'worktrees')],
    host: '127.0.0.1',
    port: 0,
    authToken: '',
    commandOverrides: options.commandOverrides ?? {},
  })
  const db = new RelayDatabase(env.databasePath)
  const events = new StudioEventStore(db)
  const service = new AgentRuntimeService({ db, env, events })
  return { env, db, events, service, dataDir }
}

function missingOverrides(root: string): Record<string, string> {
  return {
    MATRIX_AGENT_EXECUTABLE_PI: path.join(root, 'missing-pi'),
    MATRIX_AGENT_EXECUTABLE_DSH: path.join(root, 'missing-dsh'),
    MATRIX_AGENT_EXECUTABLE_OPENCODE: path.join(root, 'missing-opencode'),
    MATRIX_AGENT_EXECUTABLE_CLAUDE: path.join(root, 'missing-claude'),
    MATRIX_AGENT_EXECUTABLE_CODEX: path.join(root, 'missing-codex'),
    MATRIX_AGENT_EXECUTABLE_GEMINI: path.join(root, 'missing-gemini'),
  }
}

test('discovers builtins via env overrides, caches probe results and supports refresh/probe', async () => {
  const root = makeTempDir('relay-agent-rt-')
  const { db, service } = createService(root)
  try {
    const versionWrapper = makeCommandWrapper(path.join(root, 'bin-version'), PROBE_AGENT_SCRIPT, 'pi', {
      env: { FAKE_PROBE_MODE: 'version' },
    })
    const failWrapper = makeCommandWrapper(path.join(root, 'bin-fail'), PROBE_AGENT_SCRIPT, 'pi', {
      env: { FAKE_PROBE_MODE: 'fail' },
    })
    const emptyWrapper = makeCommandWrapper(path.join(root, 'bin-empty'), PROBE_AGENT_SCRIPT, 'pi', {
      env: { FAKE_PROBE_MODE: 'empty' },
    })
    const restore = withEnv({
      ...missingOverrides(root),
      MATRIX_AGENT_EXECUTABLE_PI: versionWrapper,
      MATRIX_AGENT_EXECUTABLE_CLAUDE: versionWrapper,
      MATRIX_AGENT_PROBE_TTL_MS: '60000',
    })
    try {
      const first = await service.listRuntimes()
      assert.equal(first.items.length, 6)
      assert.deepEqual(
        first.items.map((item) => item.agentId),
        ['pi', 'dsh', 'opencode', 'claude', 'codex', 'gemini'],
      )
      const pi = first.items.find((item) => item.agentId === 'pi')!
      assert.equal(pi.displayName, 'Pi')
      assert.equal(pi.source, 'builtin')
      assert.equal(pi.installed, true)
      assert.equal(pi.executablePath, versionWrapper)
      assert.equal(pi.version, 'fake-agent 1.2.3')
      assert.equal(pi.authState, 'ready')
      assert.equal(pi.error, null)
      assert.equal(pi.remediation, null)
      assert.deepEqual(pi.capabilities.chatModes, ['structured', 'pty'])
      assert.equal(pi.capabilities.terminal, true)
      assert.ok(pi.capabilities.supportedArgs.includes('--model'))
      assert.equal(pi.enabled, true)
      const claude = first.items.find((item) => item.agentId === 'claude')!
      assert.equal(claude.installed, true)
      assert.equal(claude.version, 'fake-agent 1.2.3')
      const codex = first.items.find((item) => item.agentId === 'codex')!
      assert.equal(codex.installed, false)
      assert.equal(codex.executablePath, null)
      assert.match(codex.remediation ?? '', /codex|CODEX/)
      const row = db
        .prepare("SELECT * FROM studio_agent_runtimes WHERE host_id = 'local' AND agent_id = 'pi'")
        .get() as Record<string, unknown>
      assert.equal(row.executable_path, versionWrapper)
      assert.equal(row.version, 'fake-agent 1.2.3')

      // Cached result is reused without refresh even after the env override changes.
      const restoreSwitch = withEnv({ MATRIX_AGENT_EXECUTABLE_PI: failWrapper })
      try {
        const cached = await service.listRuntimes()
        const cachedPi = cached.items.find((item) => item.agentId === 'pi')!
        assert.equal(cachedPi.version, 'fake-agent 1.2.3')
        assert.equal(cachedPi.executablePath, versionWrapper)
        assert.equal(cachedPi.authState, 'ready')

        // Explicit probe forces a fresh probe for the requested agent.
        const probed = await service.probe({ agentId: 'pi' })
        const probedPi = probed.items.find((item) => item.agentId === 'pi')!
        assert.equal(probedPi.executablePath, failWrapper)
        assert.equal(probedPi.installed, true)
        assert.equal(probedPi.authState, 'needs_login')
        assert.equal(probedPi.error?.code, 'PROBE_FAILED')
        assert.equal(probedPi.error?.exitCode, 3)
        assert.equal(probedPi.version, null)
        assert.match(probedPi.remediation ?? '', /登录|login/i)
      } finally {
        restoreSwitch()
      }

      // refresh=1 re-probes against the current environment.
      const refreshed = await service.listRuntimes({ refresh: true })
      const refreshedPi = refreshed.items.find((item) => item.agentId === 'pi')!
      assert.equal(refreshedPi.executablePath, versionWrapper)
      assert.equal(refreshedPi.version, 'fake-agent 1.2.3')
      assert.equal(refreshedPi.authState, 'ready')

      // TTL expiry triggers an automatic re-probe.
      const restoreTtl = withEnv({
        MATRIX_AGENT_EXECUTABLE_PI: emptyWrapper,
        MATRIX_AGENT_PROBE_TTL_MS: '20',
      })
      try {
        await new Promise((resolve) => setTimeout(resolve, 35))
        const afterTtl = await service.listRuntimes()
        const ttlPi = afterTtl.items.find((item) => item.agentId === 'pi')!
        assert.equal(ttlPi.executablePath, emptyWrapper)
        assert.equal(ttlPi.installed, true)
        assert.equal(ttlPi.version, null)
        assert.equal(ttlPi.authState, 'unknown')
        assert.equal(ttlPi.error, null)
      } finally {
        restoreTtl()
      }

      await assert.rejects(
        () => service.probe({ agentId: 'nope' }),
        (error: unknown) => error instanceof ApiError && error.statusCode === 404,
      )
    } finally {
      restore()
    }
  } finally {
    db.close()
  }
})

test('probe handles timeout, login failure, empty output, noisy output and missing binaries', async () => {
  const root = makeTempDir('relay-agent-rt-')
  const { db, service } = createService(root, {
    commandOverrides: { OPENCODE: 'matrix-definitely-missing-cli-xyz' },
  })
  try {
    const timeoutWrapper = makeCommandWrapper(path.join(root, 'bin-timeout'), PROBE_AGENT_SCRIPT, 'pi', {
      env: { FAKE_PROBE_MODE: 'timeout' },
    })
    const failWrapper = makeCommandWrapper(path.join(root, 'bin-fail'), PROBE_AGENT_SCRIPT, 'claude', {
      env: { FAKE_PROBE_MODE: 'fail' },
    })
    const emptyWrapper = makeCommandWrapper(path.join(root, 'bin-empty'), PROBE_AGENT_SCRIPT, 'codex', {
      env: { FAKE_PROBE_MODE: 'empty' },
    })
    const noisyWrapper = makeCommandWrapper(path.join(root, 'bin-noisy'), PROBE_AGENT_SCRIPT, 'gemini', {
      env: { FAKE_PROBE_MODE: 'noisy' },
    })
    const restore = withEnv({
      ...missingOverrides(root),
      MATRIX_AGENT_EXECUTABLE_OPENCODE: undefined,
      MATRIX_AGENT_EXECUTABLE_PI: timeoutWrapper,
      MATRIX_AGENT_EXECUTABLE_CLAUDE: failWrapper,
      MATRIX_AGENT_EXECUTABLE_CODEX: emptyWrapper,
      MATRIX_AGENT_EXECUTABLE_GEMINI: noisyWrapper,
      // Generous enough to survive Windows .cmd + node startup under parallel test load.
      MATRIX_AGENT_PROBE_TIMEOUT_MS: '1500',
      MATRIX_AGENT_PROBE_TTL_MS: '60000',
    })
    try {
      const startedAt = Date.now()
      const result = await service.listRuntimes({ refresh: true })
      const elapsed = Date.now() - startedAt
      assert.ok(elapsed < 8000, `probe should be bounded, took ${elapsed}ms`)

      const pi = result.items.find((item) => item.agentId === 'pi')!
      assert.equal(pi.installed, true)
      assert.equal(pi.executablePath, timeoutWrapper)
      assert.equal(pi.authState, 'unknown')
      assert.equal(pi.error?.code, 'PROBE_TIMEOUT')
      assert.ok(pi.remediation)

      const claude = result.items.find((item) => item.agentId === 'claude')!
      assert.equal(claude.installed, true)
      assert.equal(claude.authState, 'needs_login')
      assert.equal(claude.error?.code, 'PROBE_FAILED')
      assert.equal(claude.error?.exitCode, 3)
      assert.equal(claude.version, null)
      assert.match(claude.remediation ?? '', /登录|login/i)

      const codex = result.items.find((item) => item.agentId === 'codex')!
      assert.equal(codex.installed, true)
      assert.equal(codex.version, null)
      assert.equal(codex.authState, 'unknown')
      assert.equal(codex.error, null)
      assert.equal(codex.remediation, null)

      const gemini = result.items.find((item) => item.agentId === 'gemini')!
      assert.equal(gemini.installed, true)
      assert.equal(gemini.version, 'v9.9.9')
      assert.equal(gemini.authState, 'ready')
      assert.equal(gemini.error, null)

      const dsh = result.items.find((item) => item.agentId === 'dsh')!
      assert.equal(dsh.installed, false)
      assert.equal(dsh.executablePath, null)
      assert.equal(dsh.error?.code, 'EXECUTABLE_MISSING')
      assert.ok(dsh.remediation)

      const opencode = result.items.find((item) => item.agentId === 'opencode')!
      assert.equal(opencode.installed, false)
      assert.equal(opencode.executablePath, null)
      assert.equal(opencode.error, null)
      assert.match(opencode.remediation ?? '', /OpenCode|opencode/i)
    } finally {
      restore()
    }
  } finally {
    db.close()
  }
})

test('never executes repo-local or relative discovery candidates', async () => {
  const root = makeTempDir('relay-agent-rt-')
  const { db, service } = createService(root)
  const repoLocalDir = path.join(AGENT_FIXTURES_DIR, `.repo-local-probe-${process.pid}-${Date.now()}`)
  const markerPath = path.join(root, 'repo-local-ran.txt')
  try {
    fs.mkdirSync(repoLocalDir, { recursive: true })
    if (process.platform === 'win32') {
      fs.writeFileSync(
        path.join(repoLocalDir, 'codex.cmd'),
        `@echo off\r\necho RAN > "${markerPath}"\r\n`,
        'utf8',
      )
    } else {
      const candidate = path.join(repoLocalDir, 'codex')
      fs.writeFileSync(candidate, `#!/bin/sh\necho RAN > "${markerPath}"\n`, 'utf8')
      fs.chmodSync(candidate, 0o755)
    }
    const restore = withEnv({
      ...missingOverrides(root),
      MATRIX_AGENT_EXECUTABLE_CODEX: undefined,
      PATH: repoLocalDir,
      PATHEXT: '.COM;.EXE;.BAT;.CMD',
      MATRIX_AGENT_PROBE_TTL_MS: '0',
      MATRIX_AGENT_EXECUTABLE_GEMINI: './relative/gemini.cmd',
    })
    try {
      const result = await service.listRuntimes({ refresh: true })
      assert.equal(fs.existsSync(markerPath), false, 'repo-local binary must never be executed')
      const codex = result.items.find((item) => item.agentId === 'codex')!
      const repoLocalCandidate = path.join(repoLocalDir, process.platform === 'win32' ? 'codex.cmd' : 'codex')
      assert.notEqual(codex.executablePath?.toLowerCase(), repoLocalCandidate.toLowerCase())
      assert.equal(codex.installed, false)
      assert.match(codex.remediation ?? '', /codex|CODEX/)
      const gemini = result.items.find((item) => item.agentId === 'gemini')!
      assert.equal(gemini.installed, false)
      assert.equal(gemini.executablePath, null)
      assert.equal(gemini.error?.code, 'EXECUTABLE_INVALID')
    } finally {
      restore()
    }
  } finally {
    fs.rmSync(repoLocalDir, { recursive: true, force: true })
    db.close()
  }
})

test('listModels probes safely, caches results and falls back to an empty list', async () => {
  const root = makeTempDir('relay-agent-rt-')
  const { db, service } = createService(root)
  try {
    const modelsWrapper = makeCommandWrapper(path.join(root, 'bin-models'), PROBE_AGENT_SCRIPT, 'pi', {
      env: { FAKE_PROBE_MODE: 'version' },
    })
    const modelFailWrapper = makeCommandWrapper(path.join(root, 'bin-modelfail'), PROBE_AGENT_SCRIPT, 'pi', {
      env: { FAKE_PROBE_MODE: 'modelfail' },
    })
    const jsonWrapper = makeCommandWrapper(path.join(root, 'bin-modeljson'), PROBE_AGENT_SCRIPT, 'claude', {
      env: { FAKE_PROBE_MODE: 'modeljson' },
    })
    const restore = withEnv({
      ...missingOverrides(root),
      MATRIX_AGENT_EXECUTABLE_PI: modelsWrapper,
      MATRIX_AGENT_EXECUTABLE_CLAUDE: jsonWrapper,
      MATRIX_AGENT_PROBE_TTL_MS: '60000',
    })
    try {
      await service.listRuntimes({ refresh: true })
      const listed = await service.listModels('pi')
      assert.equal(listed.agentId, 'pi')
      assert.deepEqual(listed.models, ['model-alpha', 'model-beta', 'model-gamma'])
      assert.equal(listed.defaultModel, 'model-alpha')
      const row = db
        .prepare("SELECT * FROM studio_agent_runtimes WHERE agent_id = 'pi'")
        .get() as { models_json: string; default_model: string }
      assert.deepEqual(JSON.parse(row.models_json), ['model-alpha', 'model-beta', 'model-gamma'])
      assert.equal(row.default_model, 'model-alpha')

      // Cached models are returned even if the executable override changes while fresh.
      const restoreSwitch = withEnv({ MATRIX_AGENT_EXECUTABLE_PI: modelFailWrapper })
      try {
        const cached = await service.listModels('pi')
        assert.deepEqual(cached.models, ['model-alpha', 'model-beta', 'model-gamma'])
        const refreshed = await service.listRuntimes({ refresh: true })
        const pi = refreshed.items.find((item) => item.agentId === 'pi')!
        assert.equal(pi.executablePath, modelFailWrapper)
        assert.equal(pi.version, 'fake-agent 1.2.3')
        assert.deepEqual(pi.models, [])
        const fallback = await service.listModels('pi')
        assert.deepEqual(fallback.models, [])
        assert.equal(fallback.defaultModel, null)
        const meta = db
          .prepare("SELECT error_json FROM studio_agent_runtimes WHERE agent_id = 'pi'")
          .get() as { error_json: string }
        const parsedMeta = JSON.parse(meta.error_json) as { modelsProbedAt?: string; modelError?: { code: string } }
        assert.ok(parsedMeta.modelsProbedAt)
        assert.equal(parsedMeta.modelError?.code, 'MODEL_LIST_FAILED')
      } finally {
        restoreSwitch()
      }

      const jsonModels = await service.listModels('claude')
      assert.deepEqual(jsonModels.models, ['json-model-a', 'json-model-b'])
      assert.equal(jsonModels.defaultModel, 'json-model-a')

      await assert.rejects(
        () => service.listModels('unknown-agent'),
        (error: unknown) => error instanceof ApiError && error.statusCode === 404,
      )
    } finally {
      restore()
    }
  } finally {
    db.close()
  }
})

test('custom adapters and profiles validate, build launch plans and enforce defaults', async () => {
  const root = makeTempDir('relay-agent-rt-')
  const { db, env, service } = createService(root)
  try {
    const probeWrapper = makeCommandWrapper(path.join(root, 'bin-custom-probe'), PROBE_AGENT_SCRIPT, 'customprobe', {
      env: { FAKE_PROBE_MODE: 'version' },
    })
    const restore = withEnv({
      ...missingOverrides(root),
      FAKE_API_KEY: 'profile-api-key-value',
      FAKE_AGENT_ENV_DUMP_FILE: path.join(root, 'dump.json'),
    })
    try {
      assert.throws(
        () =>
          service.createCustomAdapter({
            displayName: 'Bad',
            executable: './relative/agent',
          }),
        (error: unknown) => error instanceof ApiError && error.statusCode === 400,
      )
      assert.throws(
        () =>
          service.createCustomAdapter({
            displayName: 'Bad',
            executable: path.join(root, 'does-not-exist'),
          }),
        (error: unknown) => error instanceof ApiError && error.statusCode === 400,
      )
      assert.throws(
        () =>
          service.createCustomAdapter({
            displayName: 'Bad',
            executable: root,
          }),
        (error: unknown) => error instanceof ApiError && error.statusCode === 400,
      )
      assert.throws(
        () =>
          service.createCustomAdapter({
            displayName: 'Bad',
            executable: process.execPath,
            envRefs: ['RELAY_AUTH_TOKEN'],
          }),
        (error: unknown) => error instanceof ApiError && error.statusCode === 400,
      )
      assert.throws(
        () =>
          service.createCustomAdapter({
            displayName: 'Bad',
            executable: process.execPath,
            envRefs: ['not-valid-name'],
          }),
        (error: unknown) => error instanceof ApiError && error.statusCode === 400,
      )

      const listingAdapter = service.createCustomAdapter({
        displayName: 'Custom Listing',
        executable: probeWrapper,
        probeArgs: ['--version'],
        launchArgs: [ECHO_AGENT_SCRIPT],
        modelArgs: ['--model', '{model}'],
        envRefs: ['FAKE_API_KEY'],
        capabilities: {
          chatModes: ['pty'],
          terminal: true,
          resume: true,
          models: true,
          streaming: true,
          attachments: false,
          supportedArgs: ['--effort'],
        },
      })
      assert.ok(listingAdapter.agentId.startsWith('custom:'))
      assert.equal(listingAdapter.executable, probeWrapper)
      assert.equal(listingAdapter.envRefs[0], 'FAKE_API_KEY')
      assert.deepEqual(listingAdapter.modelArgs, ['--model', '{model}'])

      const listed = await service.listRuntimes({ refresh: true })
      const runtime = listed.items.find((item) => item.agentId === listingAdapter.agentId)
      assert.ok(runtime)
      assert.equal(runtime.source, 'custom')
      assert.equal(runtime.installed, true)
      assert.equal(runtime.version, 'fake-agent 1.2.3')
      assert.equal(runtime.authState, 'ready')
      const models = await service.listModels(listingAdapter.agentId)
      assert.deepEqual(models.models, ['model-alpha', 'model-beta', 'model-gamma'])

      const tempCwd = path.join(root, 'cwd')
      fs.mkdirSync(tempCwd, { recursive: true })
      const homeDir = path.join(root, 'isolated-home')
      const profile = service.createProfile({
        agentId: 'pi',
        label: 'Isolated Pi',
        homeMode: 'isolated',
        homePath: homeDir,
        envRefs: ['FAKE_API_KEY'],
        credentialRef: 'env:FAKE_API_KEY',
      })
      assert.equal(profile.isDefault, true)
      assert.equal(profile.homeMode, 'isolated')
      assert.equal(profile.isDefault, true)
      assert.throws(
        () => service.createProfile({ agentId: 'pi', label: 'Isolated Pi' }),
        (error: unknown) => error instanceof ApiError && error.statusCode === 409,
      )
      assert.throws(
        () => service.createProfile({ agentId: 'pi', label: 'Bad Env', envRefs: ['RELAY_AUTH_TOKEN'] }),
        (error: unknown) => error instanceof ApiError && error.statusCode === 400,
      )
      assert.throws(
        () => service.createProfile({ agentId: 'pi', label: 'Bad Home', homeMode: 'isolated', homePath: 'relative/home' }),
        (error: unknown) => error instanceof ApiError && error.statusCode === 400,
      )
      assert.throws(
        () => service.createProfile({ agentId: 'unknown-agent', label: 'X' }),
        (error: unknown) => error instanceof ApiError && error.statusCode === 404,
      )

      // Ensure pi runtime is probed to installed before buildLaunch.
      const piWrapper = makeCommandWrapper(path.join(root, 'bin-pi-launch'), PROBE_AGENT_SCRIPT, 'pi', {
        env: { FAKE_PROBE_MODE: 'version' },
      })
      const restorePi = withEnv({ MATRIX_AGENT_EXECUTABLE_PI: piWrapper })
      try {
        await service.listRuntimes({ refresh: true })
        const launch = service.buildLaunch('pi', {
          mode: 'chat',
          model: 'model-x',
          effort: 'high',
          prompt: 'hello prompt',
          profileId: profile.id,
          cwd: tempCwd,
        })
        assert.equal(launch.executable, piWrapper)
        assert.equal(launch.argv[0], piWrapper)
        assert.equal(launch.chatStrategy, 'print')
        assert.deepEqual(launch.args.slice(0, 4), ['-p', '--mode', 'text', '--session-id'])
        assert.match(launch.args[4]!, /^[0-9a-f-]{36}$/)
        assert.equal(launch.args[5], '--session-dir')
        assert.equal(launch.args[6], path.join(env.dataDir, 'agent-sessions', 'pi'))
        assert.ok(launch.args.includes('--model'))
        assert.ok(launch.args.includes('--thinking'))
        assert.equal(launch.args.includes('--effort'), false)
        assert.equal(launch.print?.outputFormat, 'text')
        assert.equal(launch.print?.resumeMode, 'session-id')
        assert.equal(launch.print?.stdin, 'hello prompt')
        assert.equal(launch.print?.externalSessionId, launch.args[4])
        assert.equal(launch.initialInput, undefined)
        assert.equal(launch.cwd, tempCwd)
        assert.equal(launch.envKeys.includes('FAKE_API_KEY'), true)
        assert.equal(launch.env.FAKE_API_KEY, 'profile-api-key-value')
        assert.equal(launch.env.HOME, homeDir)
        assert.equal(launch.env.USERPROFILE, homeDir)
        assert.equal(fs.existsSync(homeDir), true)

        // Custom adapter launch model/effort args.
        const customLaunch = service.buildLaunch(listingAdapter.agentId, {
          mode: 'terminal',
          model: 'custom-model',
          effort: 'low',
          cwd: tempCwd,
        })
        assert.equal(customLaunch.executable, probeWrapper)
        assert.deepEqual(customLaunch.args, [ECHO_AGENT_SCRIPT, '--model', 'custom-model', '--effort', 'low'])
        assert.equal(customLaunch.envKeys.includes('FAKE_API_KEY'), true)
        assert.equal(customLaunch.env.FAKE_API_KEY, 'profile-api-key-value')
      } finally {
        restorePi()
      }

      // Profile update/default switching and delete rules.
      const second = service.createProfile({ agentId: 'pi', label: 'Second' })
      assert.equal(second.isDefault, false)
      assert.throws(
        () => service.deleteProfile(profile.id),
        (error: unknown) => error instanceof ApiError && error.statusCode === 409,
      )
      const switched = service.updateProfile(second.id, { isDefault: true, label: 'Second Default' })
      assert.equal(switched.isDefault, true)
      assert.equal(service.getProfile(profile.id)?.isDefault, false)
      assert.equal(service.updateProfile(profile.id, { label: 'Renamed Pi' }).label, 'Renamed Pi')
      const deleted = service.deleteProfile(profile.id)
      assert.deepEqual(deleted, { deleted: true, id: profile.id })
      assert.equal(service.getProfile(profile.id), undefined)
      assert.equal(service.listProfiles('pi').length, 1)

      // Custom adapter update/delete clears cached runtime.
      const updated = service.updateCustomAdapter(listingAdapter.id, { displayName: 'Custom Updated', launchArgs: [] })
      assert.equal(updated.displayName, 'Custom Updated')
      assert.equal(service.getRuntime(listingAdapter.agentId), undefined)
      const removed = service.deleteCustomAdapter(listingAdapter.id)
      assert.deepEqual(removed, { deleted: true, id: listingAdapter.id })
      assert.equal(service.getCustomAdapter(listingAdapter.id), undefined)
    } finally {
      restore()
    }
  } finally {
    db.close()
  }
})

test('builtin launch plans use verified print flags, persistent session ids and PTY fallback', async () => {
  const root = makeTempDir('relay-agent-rt-')
  const { db, env, service } = createService(root)
  try {
    const printCwd = path.join(root, 'print-worktree')
    const stateDir = path.join(root, 'print-state')
    fs.mkdirSync(printCwd, { recursive: true })
    const wrapper = (kind: string) =>
      makeCommandWrapper(path.join(root, `bin-${kind}`), PRINT_AGENT_SCRIPT, kind, {
        env: { FAKE_PRINT_KIND: kind, FAKE_PRINT_STATE_DIR: stateDir },
      })
    const restore = withEnv({
      ...missingOverrides(root),
      MATRIX_AGENT_EXECUTABLE_PI: wrapper('pi'),
      MATRIX_AGENT_EXECUTABLE_CLAUDE: wrapper('claude'),
      MATRIX_AGENT_EXECUTABLE_OPENCODE: wrapper('opencode'),
      MATRIX_AGENT_EXECUTABLE_DSH: wrapper('dsh'),
      MATRIX_AGENT_EXECUTABLE_GEMINI: wrapper('gemini'),
      MATRIX_AGENT_EXECUTABLE_CODEX: wrapper('pi'),
      MATRIX_AGENT_PROBE_TTL_MS: '60000',
    })
    try {
      await service.listRuntimes({ refresh: true })

      const pi = service.buildLaunch('pi', {
        mode: 'chat',
        model: 'model-x',
        effort: 'low',
        prompt: 'first prompt',
        cwd: printCwd,
      })
      assert.equal(pi.chatStrategy, 'print')
      assert.equal(pi.argv[0], pi.executable)
      assert.deepEqual(pi.argv.slice(1), pi.args)
      assert.deepEqual(pi.args.slice(0, 4), ['-p', '--mode', 'text', '--session-id'])
      assert.match(pi.args[4]!, /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/)
      assert.equal(pi.args[5], '--session-dir')
      assert.deepEqual(pi.args.slice(7), ['--model', 'model-x', '--thinking', 'low'])
      assert.equal(pi.print?.stdin, 'first prompt')
      assert.equal(pi.args.includes('first prompt'), false)

      const piResume = service.buildLaunch('pi', {
        mode: 'chat',
        externalSessionId: pi.print!.externalSessionId,
        resumeExternalSession: true,
        prompt: 'second prompt',
        cwd: printCwd,
      })
      assert.equal(piResume.print?.externalSessionId, pi.print?.externalSessionId)
      assert.equal(piResume.args.includes('--session-id'), true)
      assert.equal(piResume.args.includes(pi.print!.externalSessionId!), true)

      const claude = service.buildLaunch('claude', {
        mode: 'chat',
        model: 'claude-model',
        effort: 'medium',
        prompt: 'hello claude',
        cwd: printCwd,
      })
      assert.equal(claude.chatStrategy, 'print')
      assert.deepEqual(claude.args.slice(0, 3), ['-p', '--output-format', 'json'])
      assert.equal(claude.args[3], '--session-id')
      assert.match(claude.args[4]!, /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/)
      assert.deepEqual(claude.args.slice(5), ['--model', 'claude-model', '--effort', 'medium'])
      assert.equal(claude.print?.outputFormat, 'claude-json')
      assert.equal(claude.print?.resumeMode, 'resume')
      assert.equal(claude.print?.stdin, 'hello claude')

      const claudeResume = service.buildLaunch('claude', {
        mode: 'chat',
        externalSessionId: claude.print!.externalSessionId,
        resumeExternalSession: true,
        prompt: 'follow up',
        cwd: printCwd,
      })
      assert.equal(claudeResume.args.includes('--resume'), true)
      assert.equal(claudeResume.args.includes(claude.print!.externalSessionId!), true)
      assert.equal(claudeResume.args.includes('--session-id'), false)
      assert.equal(claudeResume.print?.stdin, 'follow up')

      const opencode = service.buildLaunch('opencode', {
        mode: 'chat',
        model: 'oc-model',
        effort: 'high',
        prompt: 'hello oc',
        cwd: printCwd,
      })
      assert.equal(opencode.chatStrategy, 'print')
      assert.deepEqual(opencode.args, ['run', '--format', 'json', '--model', 'oc-model', '--', 'hello oc'])
      assert.equal(opencode.args.includes('--effort'), false)
      assert.equal(opencode.print?.outputFormat, 'opencode-json')
      assert.equal(opencode.print?.externalSessionId, null)
      const opencodeResume = service.buildLaunch('opencode', {
        mode: 'chat',
        externalSessionId: 'ses_existing_1',
        resumeExternalSession: true,
        prompt: 'next oc',
        cwd: printCwd,
      })
      assert.deepEqual(opencodeResume.args, ['run', '--format', 'json', '--session', 'ses_existing_1', '--', 'next oc'])

      const dsh = service.buildLaunch('dsh', {
        mode: 'chat',
        model: 'ignored-model',
        effort: 'high',
        prompt: 'dsh task',
        cwd: printCwd,
      })
      assert.equal(dsh.chatStrategy, 'print')
      assert.deepEqual(dsh.args, ['--profile', 'headless', '-'])
      assert.equal(dsh.print?.stdin, 'dsh task')
      assert.equal(dsh.print?.externalSessionId, null)
      assert.equal(dsh.print?.resumeMode, 'none')
      assert.equal(dsh.args.includes('--model'), false)
      assert.equal(dsh.args.includes('--effort'), false)

      const gemini = service.buildLaunch('gemini', {
        mode: 'chat',
        model: 'gemini-model',
        effort: 'high',
        prompt: 'gemini prompt',
        cwd: printCwd,
      })
      assert.equal(gemini.chatStrategy, 'print')
      assert.deepEqual(gemini.args, ['-p', 'gemini prompt', '--model', 'gemini-model'])
      assert.equal(gemini.print?.resumeMode, 'none')
      assert.equal(gemini.print?.externalSessionId, null)

      const piTerminal = service.buildLaunch('pi', {
        mode: 'terminal',
        model: 'model-t',
        effort: 'high',
        prompt: 'terminal seed',
        cwd: printCwd,
      })
      assert.equal(piTerminal.chatStrategy, 'pty')
      assert.equal(piTerminal.print, undefined)
      assert.deepEqual(piTerminal.args, ['--model', 'model-t', '--thinking', 'high'])
      assert.equal(piTerminal.initialInput, 'terminal seed\n')

      const claudeTerminal = service.buildLaunch('claude', {
        mode: 'terminal',
        model: 'claude-t',
        effort: 'low',
        cwd: printCwd,
      })
      assert.equal(claudeTerminal.chatStrategy, 'pty')
      assert.deepEqual(claudeTerminal.args, ['--model', 'claude-t', '--effort', 'low'])

      const codexChat = service.buildLaunch('codex', {
        mode: 'chat',
        model: 'codex-m',
        prompt: 'fallback chat',
        cwd: printCwd,
      })
      assert.equal(codexChat.chatStrategy, 'pty')
      assert.deepEqual(codexChat.args, ['--model', 'codex-m'])
      assert.equal(codexChat.initialInput, 'fallback chat\n')

      const restorePty = withEnv({ MATRIX_AGENT_CHAT_STRATEGY: 'pty' })
      try {
        const forcedPty = service.buildLaunch('pi', {
          mode: 'chat',
          model: 'ptymodel',
          effort: 'medium',
          prompt: 'forced pty',
          cwd: printCwd,
        })
        assert.equal(forcedPty.chatStrategy, 'pty')
        assert.deepEqual(forcedPty.args, ['--model', 'ptymodel', '--thinking', 'medium'])
        assert.equal(forcedPty.initialInput, 'forced pty\n')
      } finally {
        restorePty()
      }

      await assert.rejects(
        () => Promise.resolve().then(() => service.buildLaunch('pi', { mode: 'chat', effort: 'extreme' })),
        (error: unknown) => error instanceof ApiError && error.statusCode === 400,
      )
    } finally {
      restore()
    }
  } finally {
    db.close()
  }
})

test('runtime HTTP routes enforce operator role, strict validation and idempotency', async () => {
  const root = makeTempDir('relay-agent-rt-')
  const { db, env, service } = createService(root)
  const piWrapper = makeCommandWrapper(path.join(root, 'bin-http'), PROBE_AGENT_SCRIPT, 'pi', {
    env: { FAKE_PROBE_MODE: 'version' },
  })
  const restore = withEnv({ ...missingOverrides(root), MATRIX_AGENT_EXECUTABLE_PI: piWrapper })
  const app = createMiniApp(registerStudioAgentRuntimeRoutes, { db, env, studioAgentRuntime: service })
  const agentApp = createMiniApp(
    registerStudioAgentRuntimeRoutes,
    { db, env, studioAgentRuntime: service },
    { relayAuthRole: 'agent' },
  )
  try {
    const list = await app.inject({ method: 'GET', url: '/api/v1/studio/agent-runtimes?refresh=1' })
    assert.equal(list.statusCode, 200, list.body)
    const listBody = list.json()
    assert.equal(listBody.ok, true)
    assert.equal(listBody.data.items.length, 6)
    assert.ok(listBody.data.refreshedAt)
    assert.equal(list.headers['cache-control'], 'no-store')

    const badQuery = await app.inject({ method: 'GET', url: '/api/v1/studio/agent-runtimes?bogus=1' })
    assert.equal(badQuery.statusCode, 400)

    const rejected = await agentApp.inject({ method: 'GET', url: '/api/v1/studio/agent-runtimes' })
    assert.equal(rejected.statusCode, 403)
    assert.equal(rejected.json().error.code, 'FORBIDDEN')

    const missingKey = await app.inject({
      method: 'POST',
      url: '/api/v1/studio/agent-runtimes/probe',
      payload: {},
    })
    assert.equal(missingKey.statusCode, 400)

    const probe = await app.inject({
      method: 'POST',
      url: '/api/v1/studio/agent-runtimes/probe',
      headers: { 'idempotency-key': 'probe-1' },
      payload: { agentId: 'pi' },
    })
    assert.equal(probe.statusCode, 200, probe.body)
    assert.equal(probe.json().data.items.find((item: any) => item.agentId === 'pi').version, 'fake-agent 1.2.3')

    const models = await app.inject({ method: 'GET', url: '/api/v1/studio/agent-runtimes/pi/models' })
    assert.equal(models.statusCode, 200, models.body)
    assert.deepEqual(models.json().data.models, ['model-alpha', 'model-beta', 'model-gamma'])

    const customCreate = await app.inject({
      method: 'POST',
      url: '/api/v1/studio/agent-custom-adapters',
      headers: { 'idempotency-key': 'custom-1' },
      payload: {
        displayName: 'HTTP Custom',
        executable: piWrapper,
        probeArgs: ['--version'],
        capabilities: { terminal: true, models: false },
      },
    })
    assert.equal(customCreate.statusCode, 201, customCreate.body)
    const adapterId = customCreate.json().data.adapter.id
    const customPatch = await app.inject({
      method: 'PATCH',
      url: `/api/v1/studio/agent-custom-adapters/${adapterId}`,
      headers: { 'idempotency-key': 'custom-patch' },
      payload: { displayName: 'HTTP Custom 2' },
    })
    assert.equal(customPatch.statusCode, 200, customPatch.body)
    assert.equal(customPatch.json().data.adapter.displayName, 'HTTP Custom 2')
    const customDelete = await app.inject({
      method: 'DELETE',
      url: `/api/v1/studio/agent-custom-adapters/${adapterId}`,
      headers: { 'idempotency-key': 'custom-del' },
    })
    assert.equal(customDelete.statusCode, 200, customDelete.body)
    assert.equal(customDelete.json().data.deleted, true)

    const profileCreate = await app.inject({
      method: 'POST',
      url: '/api/v1/studio/agent-profiles',
      headers: { 'idempotency-key': 'profile-1' },
      payload: { agentId: 'pi', label: 'HTTP Profile', envRefs: ['FAKE_API_KEY'] },
    })
    assert.equal(profileCreate.statusCode, 201, profileCreate.body)
    const profileId = profileCreate.json().data.profile.id
    const replay = await app.inject({
      method: 'POST',
      url: '/api/v1/studio/agent-profiles',
      headers: { 'idempotency-key': 'profile-1' },
      payload: { agentId: 'pi', label: 'HTTP Profile', envRefs: ['FAKE_API_KEY'] },
    })
    assert.equal(replay.statusCode, 201)
    assert.equal(replay.json().data.profile.id, profileId)

    const profileList = await app.inject({
      method: 'GET',
      url: '/api/v1/studio/agent-profiles?agentId=pi',
    })
    assert.equal(profileList.statusCode, 200)
    assert.equal(profileList.json().data.items.length, 1)

    const profilePatch = await app.inject({
      method: 'PATCH',
      url: `/api/v1/studio/agent-profiles/${profileId}`,
      headers: { 'idempotency-key': 'profile-patch' },
      payload: { label: 'HTTP Profile Renamed' },
    })
    assert.equal(profilePatch.statusCode, 200, profilePatch.body)
    assert.equal(profilePatch.json().data.profile.label, 'HTTP Profile Renamed')

    const deleteDefault = await app.inject({
      method: 'DELETE',
      url: `/api/v1/studio/agent-profiles/${profileId}`,
      headers: { 'idempotency-key': 'profile-del-fail' },
    })
    assert.equal(deleteDefault.statusCode, 409)
    assert.equal(deleteDefault.json().error.code, 'RESOURCE_IN_USE')

    const unknownField = await app.inject({
      method: 'POST',
      url: '/api/v1/studio/agent-profiles',
      headers: { 'idempotency-key': 'profile-bad' },
      payload: { agentId: 'pi', label: 'Bad', extra: true },
    })
    assert.equal(unknownField.statusCode, 400)
  } finally {
    restore()
    await app.close()
    await agentApp.close()
    db.close()
  }
})
