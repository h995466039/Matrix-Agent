import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { buildKillPlan, LfLineDecoder } from '../src/process.js'
import { validateAndCreateWorktreeRoot, assertRealPathInside } from '../src/safety.js'
import { assertContained } from '../src/util.js'
import { renderBranch, parseTestSummary } from '../src/git.js'
import { countTestCases, parseTestCases } from '../src/test-parser.js'
import { assessContractImpact, isContractFile } from '../src/contracts.js'
import { probeCommand } from '../src/adapters.js'
import { ApiError } from '../src/errors.js'
import { fixtureCommand, makeTempDir } from './helper.js'

test('Windows kill plan uses taskkill /PID <pid> /T /F and POSIX uses process group signal', () => {
  const winPlan = buildKillPlan(4321, 'win32', 'SIGTERM', true)
  assert.equal(winPlan.kind, 'windows-taskkill')
  assert.equal(winPlan.command, 'taskkill')
  assert.deepEqual(winPlan.args, ['/PID', '4321', '/T', '/F'])

  const posixGroup = buildKillPlan(4321, 'linux', 'SIGTERM', true)
  assert.equal(posixGroup.kind, 'posix-signal')
  assert.equal(posixGroup.pid, -4321)
  assert.equal(posixGroup.signal, 'SIGTERM')

  const posixDirect = buildKillPlan(4321, 'darwin', 'SIGKILL', false)
  assert.equal(posixDirect.kind, 'posix-signal')
  assert.equal(posixDirect.pid, 4321)
  assert.equal(posixDirect.signal, 'SIGKILL')
})

test('LfLineDecoder handles LF, CRLF, split chunks, trailing fragment without LF, and max line overflow', () => {
  const lines: string[] = []
  const overflows: number[] = []
  const decoder = new LfLineDecoder(64)
  const collect = (res: { lines: string[]; overflows: Array<{ bytes: number }> }) => {
    lines.push(...res.lines)
    overflows.push(...res.overflows.map((item) => item.bytes))
  }

  collect(decoder.push(Buffer.from('{"a":1}\r\n{"b":"hello ')))
  collect(decoder.push(Buffer.from('world"}\n{"c":3}\r\n')))
  collect(decoder.push(Buffer.from(`${'x'.repeat(120)}\n`)))
  collect(decoder.push(Buffer.from('{"tail":true}')))
  collect(decoder.end())

  assert.deepEqual(lines, ['{"a":1}', '{"b":"hello world"}', '{"c":3}', '{"tail":true}'])
  assert.equal(overflows.length, 1)
  assert.ok((overflows[0] ?? 0) > 64)
})

test('Path safety blocks relative paths, escapes outside allowlist, and worktrees inside source repo', () => {
  const root = makeTempDir('relay-safety-')
  try {
    const allowed = path.join(root, 'allowed-wt')
    const outside = path.join(root, 'outside-wt')
    const repoDir = path.join(root, 'allowed-wt', 'repo')
    fs.mkdirSync(repoDir, { recursive: true })

    assert.throws(
      () => validateAndCreateWorktreeRoot('relative/worktrees', [allowed]),
      (err: unknown) => err instanceof ApiError && err.code === 'VALIDATION_ERROR',
    )

    assert.throws(
      () => validateAndCreateWorktreeRoot(outside, [allowed]),
      (err: unknown) => err instanceof ApiError && err.code === 'PATH_NOT_ALLOWED',
    )

    assert.throws(
      () => validateAndCreateWorktreeRoot(path.join(repoDir, 'nested'), [allowed], repoDir),
      (err: unknown) => err instanceof ApiError && err.code === 'PATH_NOT_ALLOWED',
    )

    assert.throws(
      () => assertContained(allowed, path.resolve(allowed, '..', 'secret.txt')),
      (err: unknown) => err instanceof ApiError && err.code === 'PATH_NOT_ALLOWED',
    )

    const safeFile = path.join(allowed, 'ok.txt')
    fs.writeFileSync(safeFile, 'ok', 'utf8')
    assert.equal(assertRealPathInside(allowed, safeFile), fs.realpathSync.native(safeFile))
  } finally {
    fs.rmSync(root, { recursive: true, force: true })
  }
})

test('Branch template sanitization and explainable test summary parser', () => {
  const branch = renderBranch({
    template: 'relay/{mission}/{project}/{task}/{runId}',
    type: 'pi',
    mission: 'MSN-100',
    project: 'CHECKOUT_WEB',
    task: 'fix tax..calc // now!',
    runId: 'RUN-999',
  })
  assert.equal(branch.includes('..'), false)
  assert.equal(branch.includes(' '), false)
  assert.match(branch, /^relay\/MSN-100\/CHECKOUT_WEB\//)

  const vitestSummary = parseTestSummary(['PASS test/tax.test.ts', 'Tests  1 failed | 5 passed | 2 skipped (8)'])
  assert.equal(vitestSummary.detected, true)
  assert.equal(vitestSummary.testsPassed, 5)
  assert.equal(vitestSummary.testsFailed, 1)
  assert.equal(vitestSummary.testsSkipped, 2)

  const unknown = parseTestSummary(['just compiling...', 'done'])
  assert.equal(unknown.detected, false)
  assert.equal(unknown.testsPassed, 0)

  const nodeSpec = parseTestSummary([
    '✔ creates an order (1.2ms)',
    'ℹ tests 5',
    'ℹ suites 1',
    'ℹ pass 5',
    'ℹ fail 0',
    'ℹ skipped 0',
    'ℹ todo 0',
    'ℹ duration_ms 12.3',
  ])
  assert.equal(nodeSpec.detected, true)
  assert.equal(nodeSpec.testsPassed, 5)
  assert.equal(nodeSpec.testsFailed, 0)
  assert.equal(nodeSpec.testsSkipped, 0)

  const piEnvelope = JSON.stringify({
    type: 'tool_execution_end',
    toolName: 'bash',
    result: { content: [{ type: 'text', text: 'ℹ tests 5\nℹ pass 5\nℹ fail 0\nℹ skipped 0' }] },
  })
  const fromPi = parseTestSummary([piEnvelope])
  assert.equal(fromPi.detected, true)
  assert.equal(fromPi.testsPassed, 5)

  const dshEnvelope = JSON.stringify({
    type: 'tool_result',
    result: 'TAP version 13\n# tests 3\n# pass 2\n# fail 1',
  })
  const fromDsh = parseTestSummary([dshEnvelope])
  assert.equal(fromDsh.detected, true)
  assert.equal(fromDsh.testsPassed, 2)
  assert.equal(fromDsh.testsFailed, 1)
})

test('probeCommand detects healthy fixture CLI and classifies missing binary as offline ENOENT', async () => {
  const okResult = await probeCommand(fixtureCommand('fake-pi'), 5_000)
  assert.equal(okResult.status, 'online')
  assert.equal(okResult.version, '1.7.0-fake')
  assert.ok(okResult.latencyMs >= 0)

  const missing = await probeCommand('relay-definitely-missing-cli-binary-xyz', 3_000)
  assert.equal(missing.status, 'offline')
  assert.ok(missing.probeError && /ENOENT|not found|找不到|不存在/i.test(missing.probeError))
})

test('parseTestCases extracts Vitest, Jest traces, pytest and Go result lines', () => {
  const vitest = parseTestCases([
    '✓ src/tax.test.ts > tax > adds cents (12 ms)',
    '× src/tax.test.ts > tax > rounds currency (5 ms)',
    'FAIL  src/tax.test.ts > tax > rounds currency',
    'AssertionError: expected 1.005 to be 1.01',
    ' ❯ src/tax.test.ts:10:5',
    'Tests  1 failed | 1 passed (2)',
  ])
  assert.equal(vitest.length, 2)
  assert.equal(vitest[0]!.status, 'passed')
  assert.equal(vitest[0]!.durationMs, 12)
  assert.equal(vitest[1]!.status, 'failed')
  assert.match(vitest[1]!.errorTrace ?? '', /expected 1\.005/)
  assert.deepEqual(countTestCases(vitest), { passed: 1, failed: 1, skipped: 0 })

  const pytest = parseTestCases([
    'tests/test_tax.py::test_add PASSED [ 50%]',
    'tests/test_tax.py::test_round FAILED [100%]',
    '=================================== FAILURES ===================================',
    '____________________________ test_round ____________________________',
    'E   assert 1.0 == 1.01',
  ])
  assert.equal(pytest.length, 2)
  assert.equal(pytest[1]!.suite, 'tests/test_tax.py')
  assert.equal(pytest[1]!.status, 'failed')
  assert.match(pytest[1]!.errorTrace ?? '', /assert 1\.0 == 1\.01/)

  const go = parseTestCases([
    '--- PASS: TestAdd (0.01s)',
    '--- FAIL: TestRound (0.02s)',
  ])
  assert.equal(go.length, 2)
  assert.equal(go[1]!.name, 'TestRound')
  assert.equal(go[1]!.durationMs, 20)

  const jest = parseTestCases([
    'PASS src/orders.test.ts',
    '  ✓ creates an order (3 ms)',
    '  ✕ rejects invalid order (4 ms)',
    '  ● orders › rejects invalid order',
    '    expect(received).toBe(expected)',
    '    Received: "ok"',
  ])
  assert.equal(jest.length, 2)
  assert.equal(jest[1]!.status, 'failed')
  assert.match(jest[1]!.errorTrace ?? '', /Received: "ok"/)

  const embedded = parseTestCases([JSON.stringify({
    type: 'tool_execution_end',
    result: '✔ creates an order (3 ms)\n✔ rejects invalid order (4 ms)\nℹ tests 2\nℹ pass 2',
  })])
  assert.equal(embedded.length, 2)
  assert.equal(embedded[0]!.name, 'creates an order')
  assert.equal(embedded[0]!.durationMs, 3)
})

test('assessContractImpact flags OpenAPI, protobuf and contract-directory changes', () => {
  const diff = [
    {
      path: 'api/openapi.yaml',
      additions: 12,
      deletions: 3,
      status: 'modified' as const,
      hunks: '',
    },
    {
      path: 'proto/orders.proto',
      additions: 5,
      deletions: 0,
      status: 'added' as const,
      hunks: '',
    },
    {
      path: 'src/server.ts',
      additions: 9,
      deletions: 2,
      status: 'modified' as const,
      hunks: '',
    },
  ]
  assert.equal(isContractFile('api/openapi.yaml'), 'OpenAPI')
  assert.equal(isContractFile('src/server.ts'), undefined)

  const assessment = assessContractImpact(diff, 'RUN-1', 'abc123')
  assert.equal(assessment.filesTouched, 2)
  assert.equal(assessment.insertions, 17)
  assert.equal(assessment.deletions, 3)
  assert.match(assessment.impact, /2 个契约文件变更/)
  assert.match(assessment.impact, /openapi\.yaml/)
  assert.match(assessment.impactEn, /contract file change/)

  const manifest = JSON.parse(assessment.manifest)
  assert.equal(manifest.affected.length, 2)
  assert.equal(manifest.affected[0].kind, 'OpenAPI')

  const none = assessContractImpact([], 'RUN-2', 'def456')
  assert.equal(none.filesTouched, 0)
  assert.match(none.impact, /未检测到/)
})
