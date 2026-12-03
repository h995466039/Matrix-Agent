import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { buildKillPlan, LfLineDecoder } from '../src/process.js'
import { validateAndCreateWorktreeRoot, assertRealPathInside } from '../src/safety.js'
import { assertContained } from '../src/util.js'
import { renderBranch, parseTestSummary } from '../src/git.js'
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
