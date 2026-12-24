import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import test from 'node:test'
import { fileURLToPath } from 'node:url'
import { DshAdapter } from '../src/adapters.js'
import {
  DshPermissionModeError,
  dshHelpArgs,
  dshRunArgs,
  dshTransport,
  dshVersionArgs,
  dshWritePermissionMode,
  formatDshFailureReason,
  isDshTuiCommand,
  isDshWorkspaceIsolationFailure,
} from '../src/dsh-command.js'
import { startV5Attempt } from '../src/harnesses/drivers.js'
import { parseTestToolResult, summarizeToolActivity } from '../src/work-conversation/service.js'
import { createTestApp, fixtureCommand, makeTempDir } from './helper.js'

const here = path.dirname(fileURLToPath(import.meta.url))

function createDshTuiWrapper(root: string): string {
  const script = path.join(here, 'fixtures', 'fake-dsh-tui.mjs')
  if (process.platform === 'win32') {
    const wrapper = path.join(root, 'dsh-tui.cmd')
    fs.writeFileSync(wrapper, `@echo off\r\n"${process.execPath}" "${script}" %*\r\n`, 'utf8')
    return wrapper
  }
  const wrapper = path.join(root, 'dsh-tui')
  fs.writeFileSync(wrapper, `#!/bin/sh\nexec "${process.execPath}" "${script}" "$@"\n`, {
    mode: 0o755,
  })
  return wrapper
}

function readTrace(file: string): Array<{ args: string[]; forwarded: string[]; cwd: string }> {
  if (!fs.existsSync(file)) return []
  return fs
    .readFileSync(file, 'utf8')
    .split(/\r?\n/)
    .filter(Boolean)
    .map((line) => JSON.parse(line) as { args: string[]; forwarded: string[]; cwd: string })
}

test('dsh-tui detection and argument builders preserve native DSH behavior', () => {
  assert.equal(isDshTuiCommand('dsh-tui'), true)
  assert.equal(isDshTuiCommand('C:\\Users\\demo\\AppData\\Roaming\\npm\\dsh-tui.cmd'), true)
  assert.equal(isDshTuiCommand('/usr/local/bin/dsh-tui'), true)
  assert.equal(isDshTuiCommand('dsh'), false)
  assert.equal(isDshTuiCommand('fake-dsh.cmd'), false)
  assert.equal(dshTransport('dsh-tui'), 'dsh-tui')
  assert.equal(dshTransport('dsh'), 'dsh-direct')
  assert.deepEqual(dshVersionArgs('dsh-tui', 'launcher'), ['--version'])
  assert.deepEqual(dshVersionArgs('dsh-tui', 'runtime'), ['dsh', '--version'])
  assert.deepEqual(dshVersionArgs('dsh', 'runtime'), ['--version'])
  assert.deepEqual(dshHelpArgs('dsh-tui'), ['dsh', '--profile', 'headless', '--help'])
  assert.deepEqual(dshHelpArgs('dsh'), ['--profile', 'headless', '--help'])
  assert.deepEqual(
    dshRunArgs('dsh-tui', {
      readOnly: true,
      nativeSession: true,
      sessionId: 'session-1',
    }),
    [
      'dsh',
      '--profile',
      'headless',
      '--permission-mode',
      'read-only',
      '--approval-policy',
      'never',
      '--session-id',
      'session-1',
      '--json',
      '-',
    ],
  )
  assert.deepEqual(
    dshRunArgs('dsh', { patch: '/tmp/coordinator.patch.yml', readOnly: true }),
    [
      '--profile',
      'headless',
      '--patch',
      '/tmp/coordinator.patch.yml',
      '--permission-mode',
      'read-only',
      '--approval-policy',
      'never',
      '--json',
      '-',
    ],
  )
  assert.deepEqual(
    dshRunArgs('dsh-tui', {
      permissionMode: 'workspace-write',
      nativeSession: true,
      sessionId: 'session-1',
    }),
    [
      'dsh',
      '--profile',
      'headless',
      '--permission-mode',
      'workspace-write',
      '--approval-policy',
      'never',
      '--session-id',
      'session-1',
      '--json',
      '-',
    ],
  )
  assert.deepEqual(
    dshRunArgs('dsh-tui', { env: {} }),
    [
      'dsh',
      '--profile',
      'headless',
      '--permission-mode',
      'workspace-write',
      '--approval-policy',
      'never',
      '--json',
      '-',
    ],
  )
  assert.deepEqual(
    dshRunArgs('dsh', { env: { DSH_PERMISSION_MODE: 'danger-full-access' } }),
    [
      '--profile',
      'headless',
      '--permission-mode',
      'danger-full-access',
      '--approval-policy',
      'never',
      '--json',
      '-',
    ],
  )
  assert.equal(dshWritePermissionMode({ env: {} }), 'workspace-write')
  assert.equal(dshWritePermissionMode({ env: { DSH_PERMISSION_MODE: '' } }), 'workspace-write')
  assert.equal(
    dshWritePermissionMode({ env: { DSH_PERMISSION_MODE: 'workspace-write' } }),
    'workspace-write',
  )
  assert.equal(
    dshWritePermissionMode({ env: { DSH_PERMISSION_MODE: 'danger-full-access' } }),
    'danger-full-access',
  )
  assert.throws(
    () => dshWritePermissionMode({ env: { DSH_PERMISSION_MODE: 'read-only' } }),
    (error: unknown) =>
      error instanceof DshPermissionModeError &&
      /reserved for planning/.test(error.message) &&
      /DSH_PERMISSION_MODE=danger-full-access/.test(error.message),
  )
  assert.throws(
    () => dshWritePermissionMode({ env: { DSH_PERMISSION_MODE: 'auto' } }),
    (error: unknown) =>
      error instanceof DshPermissionModeError &&
      /Invalid DSH_PERMISSION_MODE/.test(error.message) &&
      /workspace-write, danger-full-access/.test(error.message),
  )
  assert.throws(
    () => dshRunArgs('dsh-tui', { permissionMode: 'full-access' }),
    DshPermissionModeError,
  )
})

test('DSH workspace isolation failures stay fail-closed with an explicit manual configuration path', () => {
  const sandboxFailure =
    'sandbox-local: windows-acl workspace grant failed: Win32Error: SetNamedSecurityInfoW failed (Win32 5): grantWrite(F:\\temp\\repo).'
  assert.equal(isDshWorkspaceIsolationFailure(sandboxFailure), true)
  assert.equal(isDshWorkspaceIsolationFailure("error: unknown option '--permission-mode'"), true)
  assert.equal(isDshWorkspaceIsolationFailure('write denied: path outside workspace'), false)
  const formatted = formatDshFailureReason(sandboxFailure, { writeMode: true })
  assert.ok(formatted.startsWith(sandboxFailure))
  assert.match(formatted, /DSH_PERMISSION_MODE=danger-full-access/)
  assert.match(formatted, /never switches to it automatically/i)
  assert.match(formatted, /docs\/DSH_RUNTIME\.md/)
  assert.match(formatted, /workspace-write/)
  const readOnlyFormatted = formatDshFailureReason('SANDBOX_UNAVAILABLE', { writeMode: false })
  assert.equal(readOnlyFormatted.includes('DSH_PERMISSION_MODE=danger-full-access'), false)
  assert.match(readOnlyFormatted, /never escalates/i)
})

test('dsh-tui write attempts reject invalid DSH_PERMISSION_MODE without spawning or escalating', async (context) => {
  const root = makeTempDir('relay-dsh-tui-invalid-mode-')
  const wrapper = createDshTuiWrapper(root)
  const instance = await createTestApp(root, {
    commandOverrides: {
      PI: fixtureCommand('fake-pi'),
      DSH: wrapper,
      OPENCODE: fixtureCommand('fake-opencode'),
    },
  })
  context.after(instance.close)
  const traceFile = path.join(root, 'invalid-mode-trace.jsonl')
  const previousMode = process.env.DSH_PERMISSION_MODE
  const previousTrace = process.env.RELAY_FAKE_DSH_TUI_TRACE_FILE
  process.env.DSH_PERMISSION_MODE = 'auto'
  process.env.RELAY_FAKE_DSH_TUI_TRACE_FILE = traceFile
  context.after(() => {
    if (previousMode === undefined) delete process.env.DSH_PERMISSION_MODE
    else process.env.DSH_PERMISSION_MODE = previousMode
    if (previousTrace === undefined) delete process.env.RELAY_FAKE_DSH_TUI_TRACE_FILE
    else process.env.RELAY_FAKE_DSH_TUI_TRACE_FILE = previousTrace
  })
  const config = instance.services.config.harness('DSH')
  assert.throws(
    () =>
      startV5Attempt({
        attemptId: 'ATT-invalid-mode',
        runId: 'RUN-invalid-mode',
        prompt: 'Write a file.',
        cwd: root,
        tempDir: root,
        command: wrapper,
        harness: 'DSH',
        config,
        provider: '',
        model: '',
        reasoningEffort: '',
        readOnly: false,
        nativeSession: false,
        maxLineBytes: 1_000_000,
        onEvent: () => {},
        onSessionId: () => {},
        onLog: () => {},
        onProcessSpawned: () => {},
      }),
    (error: unknown) =>
      error instanceof DshPermissionModeError &&
      /Invalid DSH_PERMISSION_MODE/.test(error.message) &&
      /DSH_PERMISSION_MODE=danger-full-access/.test(error.message),
  )
  assert.equal(fs.existsSync(traceFile), false, 'invalid mode must fail before spawning dsh-tui')
})

test('dsh-tui probe records launcher/runtime versions and passthrough capabilities', async (context) => {
  const root = makeTempDir('relay-dsh-tui-probe-')
  const wrapper = createDshTuiWrapper(root)
  const instance = await createTestApp(root, {
    commandOverrides: {
      PI: fixtureCommand('fake-pi'),
      DSH: wrapper,
      OPENCODE: fixtureCommand('fake-opencode'),
    },
  })
  context.after(instance.close)
  const response = await instance.app.inject({
    method: 'GET',
    url: '/api/v1/harnesses?force=1',
  })
  assert.equal(response.statusCode, 200, response.body)
  const descriptor = response.json().data.items.find((item: { harness: string }) => item.harness === 'DSH')
  assert.equal(descriptor.probe.state, 'ok')
  assert.match(descriptor.version, /^dsh-tui 0\.20\.2 \/ DSH 0\.3\.0-rc\.3-test$/)
  assert.equal(descriptor.protocol, 'dsh-headless-json')
  assert.equal(descriptor.capabilities.enforcedReadOnly, 'supported')
  assert.equal(descriptor.capabilities.continueNativeSession, 'supported')
  assert.equal(descriptor.capabilities.nativeSteer, 'unsupported')
  assert.ok(descriptor.probe.evidenceRef)
  const evidence = JSON.parse(fs.readFileSync(descriptor.probe.evidenceRef, 'utf8'))
  assert.equal(evidence.transport, 'dsh-tui')
  assert.match(evidence.launcherVersion, /dsh-tui 0\.20\.2/)
  assert.equal(evidence.runtimeVersion, '0.3.0-rc.3-test')
  assert.equal(evidence.protocolVerified, true)
})

test('V5 DSH driver invokes dsh-tui dsh for read-only and native-session attempts', async (context) => {
  const root = makeTempDir('relay-dsh-tui-driver-')
  const wrapper = createDshTuiWrapper(root)
  const instance = await createTestApp(root, {
    commandOverrides: {
      PI: fixtureCommand('fake-pi'),
      DSH: wrapper,
      OPENCODE: fixtureCommand('fake-opencode'),
    },
  })
  context.after(instance.close)
  const traceFile = path.join(root, 'dsh-tui-trace.jsonl')
  const previousTrace = process.env.RELAY_FAKE_DSH_TUI_TRACE_FILE
  process.env.RELAY_FAKE_DSH_TUI_TRACE_FILE = traceFile
  context.after(() => {
    if (previousTrace === undefined) delete process.env.RELAY_FAKE_DSH_TUI_TRACE_FILE
    else process.env.RELAY_FAKE_DSH_TUI_TRACE_FILE = previousTrace
  })
  const config = instance.services.config.harness('DSH')
  const runAttempt = (options: { readOnly: boolean; nativeSession: boolean; sessionId?: string }) => {
    const events: Array<{ kind: string; text: string }> = []
    const sessionIds: string[] = []
    const handle = startV5Attempt({
      attemptId: `ATT-${options.readOnly ? 'read' : 'resume'}`,
      runId: `RUN-${options.readOnly ? 'read' : 'resume'}`,
      prompt: 'Inspect the repository without changing files.',
      cwd: root,
      tempDir: root,
      command: wrapper,
      harness: 'DSH',
      config,
      provider: '',
      model: '',
      reasoningEffort: '',
      readOnly: options.readOnly,
      ...(options.sessionId ? { sessionId: options.sessionId } : {}),
      nativeSession: options.nativeSession,
      maxLineBytes: 1_000_000,
      onEvent: (event) => events.push({ kind: event.kind, text: event.text }),
      onSessionId: (id) => sessionIds.push(id),
      onLog: () => {},
      onProcessSpawned: () => {},
    })
    return { handle, events, sessionIds }
  }

  const read = runAttempt({ readOnly: true, nativeSession: false })
  const readCompletion = await read.handle.completion
  assert.equal(readCompletion.outcome, 'success', readCompletion.reason)
  assert.equal(readCompletion.protocolFinal, true)
  assert.equal(readCompletion.sessionId, 'session-dsh-fake-001')
  assert.deepEqual(read.sessionIds, ['session-dsh-fake-001'])
  assert.ok(read.events.some((event) => event.kind === 'tool_call'))
  assert.ok(read.events.some((event) => event.kind === 'final'))
  assert.equal(fs.existsSync(path.join(root, 'dsh-change.txt')), false)

  const resumed = runAttempt({
    readOnly: false,
    nativeSession: true,
    sessionId: 'session-resume-42',
  })
  const resumedCompletion = await resumed.handle.completion
  assert.equal(resumedCompletion.outcome, 'success', resumedCompletion.reason)
  assert.equal(resumedCompletion.sessionId, 'session-resume-42')
  assert.equal(fs.readFileSync(path.join(root, 'dsh-change.txt'), 'utf8').includes('DSH wrote:'), true)

  const trace = readTrace(traceFile)
  assert.equal(trace.length, 2)
  assert.deepEqual(trace[0]!.args.slice(0, 2), ['dsh', '--profile'])
  assert.ok(trace[0]!.args.includes('--permission-mode'))
  assert.equal(trace[0]!.args.includes('--session-id'), false)
  assert.deepEqual(trace[1]!.args.slice(0, 2), ['dsh', '--profile'])
  assert.ok(trace[1]!.args.includes('--permission-mode'))
  assert.notEqual(trace[1]!.args[trace[1]!.args.indexOf('--permission-mode') + 1], 'read-only')
  assert.equal(trace[1]!.args[trace[1]!.args.indexOf('--approval-policy') + 1], 'never')
  assert.deepEqual(trace[1]!.args.slice(trace[1]!.args.indexOf('--session-id'), trace[1]!.args.indexOf('--session-id') + 2), [
    '--session-id',
    'session-resume-42',
  ])
})

test('V5 DSH write failure from workspace isolation fails closed without elevating permissions', async (context) => {
  const root = makeTempDir('relay-dsh-sandbox-failure-')
  const wrapper = createDshTuiWrapper(root)
  const instance = await createTestApp(root, {
    commandOverrides: {
      PI: fixtureCommand('fake-pi'),
      DSH: wrapper,
      OPENCODE: fixtureCommand('fake-opencode'),
    },
  })
  context.after(instance.close)
  const traceFile = path.join(root, 'sandbox-failure-trace.jsonl')
  const previousMode = process.env.DSH_PERMISSION_MODE
  const previousTrace = process.env.RELAY_FAKE_DSH_TUI_TRACE_FILE
  delete process.env.DSH_PERMISSION_MODE
  process.env.RELAY_FAKE_DSH_TUI_TRACE_FILE = traceFile
  context.after(() => {
    if (previousMode === undefined) delete process.env.DSH_PERMISSION_MODE
    else process.env.DSH_PERMISSION_MODE = previousMode
    if (previousTrace === undefined) delete process.env.RELAY_FAKE_DSH_TUI_TRACE_FILE
    else process.env.RELAY_FAKE_DSH_TUI_TRACE_FILE = previousTrace
  })
  const config = instance.services.config.harness('DSH')
  const handle = startV5Attempt({
    attemptId: 'ATT-sandbox-failure',
    runId: 'RUN-sandbox-failure',
    prompt: 'MODE:SANDBOX_FAILURE run a write command',
    cwd: root,
    tempDir: root,
    command: wrapper,
    harness: 'DSH',
    config,
    provider: '',
    model: '',
    reasoningEffort: '',
    readOnly: false,
    nativeSession: false,
    maxLineBytes: 1_000_000,
    onEvent: () => {},
    onSessionId: () => {},
    onLog: () => {},
    onProcessSpawned: () => {},
  })
  const completion = await handle.completion
  assert.equal(completion.outcome, 'failure')
  assert.match(completion.reason, /workspace isolation is unavailable/i)
  assert.match(completion.reason, /DSH_PERMISSION_MODE=danger-full-access/)
  assert.match(completion.reason, /docs\/DSH_RUNTIME\.md/)
  const trace = readTrace(traceFile)
  assert.equal(trace.length, 1, 'failure must not retry with escalated permissions')
  assert.equal(trace[0]!.args[trace[0]!.args.indexOf('--permission-mode') + 1], 'workspace-write')
  assert.equal(trace[0]!.args[trace[0]!.args.indexOf('--approval-policy') + 1], 'never')
  assert.equal(trace[0]!.args.includes('danger-full-access'), false)
})

test('legacy DSH adapter routes runs and version probes through dsh-tui', async (context) => {
  const root = makeTempDir('relay-dsh-tui-legacy-')
  const wrapper = createDshTuiWrapper(root)
  const instance = await createTestApp(root, {
    commandOverrides: {
      PI: fixtureCommand('fake-pi'),
      DSH: wrapper,
      OPENCODE: fixtureCommand('fake-opencode'),
    },
  })
  context.after(instance.close)
  const traceFile = path.join(root, 'legacy-trace.jsonl')
  const previousTrace = process.env.RELAY_FAKE_DSH_TUI_TRACE_FILE
  process.env.RELAY_FAKE_DSH_TUI_TRACE_FILE = traceFile
  context.after(() => {
    if (previousTrace === undefined) delete process.env.RELAY_FAKE_DSH_TUI_TRACE_FILE
    else process.env.RELAY_FAKE_DSH_TUI_TRACE_FILE = previousTrace
  })
  const config = instance.services.config.harness('DSH')
  const adapter = new DshAdapter()
  const probed = await adapter.probe(config, wrapper, 5_000)
  assert.equal(probed.status, 'online')
  assert.equal(probed.version, '0.3.0-rc.3-test')
  const events: Array<{ kind: string }> = []
  const handle = await adapter.startRun({
    runId: 'RUN-LEGACY',
    attempt: 1,
    cwd: root,
    prompt: 'MODE:SUCCESS legacy write',
    command: wrapper,
    config,
    provider: '',
    model: '',
    reasoningEffort: '',
    maxLineBytes: 1_000_000,
    tempDir: root,
    onEvent: (event) => events.push({ kind: event.kind }),
    onSessionId: () => {},
    onLog: () => {},
    onProcessSpawned: () => {},
  })
  const completion = await handle.completion
  assert.equal(completion.outcome, 'success', completion.reason)
  assert.ok(events.some((event) => event.kind === 'final'))
  assert.equal(fs.readFileSync(path.join(root, 'dsh-change.txt'), 'utf8').includes('DSH wrote:'), true)
  const trace = readTrace(traceFile)
  assert.deepEqual(trace.at(-1)!.args.slice(0, 2), ['dsh', '--profile'])
})

test('Node 25 reporter output is captured as DSH test evidence and pwsh is summarized', () => {
  const output = [
    '> test',
    '> node --test',
    '',
    '✔ returns id and key (0.7662ms)',
    'ℹ tests 3',
    'ℹ suites 0',
    'ℹ pass 3',
    'ℹ fail 0',
    'ℹ cancelled 0',
    'ℹ skipped 0',
    'ℹ todo 0',
    '',
  ].join('\n')
  assert.deepEqual(parseTestToolResult(output), { passed: 3, failed: 0, total: 3 })
  assert.deepEqual(parseTestToolResult('# tests 4\n# pass 2\n# fail 2\n'), {
    passed: 2,
    failed: 2,
    total: 4,
  })
  assert.equal(parseTestToolResult('command finished with no summary'), null)
  assert.equal(
    summarizeToolActivity('pwsh', JSON.stringify({ command: 'npm test' })),
    '执行命令 npm test',
  )
})
