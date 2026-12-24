import test from 'node:test'
import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import {
  copyFileSync,
  cpSync,
  existsSync,
  linkSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import {
  PORTABLE_CLI_LAUNCHER,
  renderMatrixCmd,
  stageCliResources,
  writeMatrixCmd,
} from '../../scripts/portable-cli-layout.mjs'
import { parseJson, startMockServer } from './helpers.mjs'

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..')

function cleanEnv(extra = {}) {
  const env = { ...process.env }
  delete env.MATRIX_API_TOKEN
  delete env.RELAY_AUTH_TOKEN
  delete env.MATRIX_API_BASE
  env.MATRIX_CLI_POLL_MS = '20'
  Object.assign(env, extra)
  return env
}

function runProcess(command, args, options = {}) {
  return new Promise((resolve, reject) => {
    const child = spawn(command, args, {
      cwd: options.cwd ?? repoRoot,
      env: cleanEnv(options.env),
      stdio: ['pipe', 'pipe', 'pipe'],
      windowsVerbatimArguments: Boolean(options.windowsVerbatimArguments),
    })
    let stdout = ''
    let stderr = ''
    child.stdout.setEncoding('utf8')
    child.stderr.setEncoding('utf8')
    child.stdout.on('data', (chunk) => {
      stdout += chunk
    })
    child.stderr.on('data', (chunk) => {
      stderr += chunk
    })
    const timer = setTimeout(() => {
      child.kill()
      reject(new Error(`process timeout: ${command} ${args.join(' ')}`))
    }, 15_000)
    child.on('error', (error) => {
      clearTimeout(timer)
      reject(error)
    })
    child.on('close', (code, signal) => {
      clearTimeout(timer)
      resolve({ code, signal, stdout, stderr })
    })
    child.stdin.end()
  })
}

function runMatrixCmd(cmdPath, args, options = {}) {
  // cmd.exe /s /c with verbatim arguments avoids Node re-quoting the path;
  // `call` handles a quoted .cmd path that contains spaces.
  const commandLine = `call "${cmdPath}" ${args.join(' ')}`
  return runProcess('cmd.exe', ['/d', '/s', '/c', commandLine], {
    ...options,
    windowsVerbatimArguments: true,
  })
}

function listMjsFiles(directory, prefix = '') {
  const files = []
  for (const entry of readdirSync(directory, { withFileTypes: true })) {
    const relative = prefix ? `${prefix}/${entry.name}` : entry.name
    if (entry.isDirectory()) {
      files.push(...listMjsFiles(path.join(directory, entry.name), relative))
    } else if (entry.isFile() && entry.name.endsWith('.mjs')) {
      files.push(relative)
    }
  }
  return files.sort()
}

test('portable CLI staging bundles only standalone CLI files and documented launcher', async (t) => {
  const tempRoot = mkdtempSync(path.join(os.tmpdir(), 'matrix relay cli '))
  t.after(() => rmSync(tempRoot, { recursive: true, force: true }))

  const resourcesDir = path.join(tempRoot, 'resources')
  const stagedCli = stageCliResources({ root: repoRoot, resourcesDir })
  assert.equal(stagedCli, path.join(resourcesDir, 'cli'))

  const stagedPackage = JSON.parse(readFileSync(path.join(stagedCli, 'package.json'), 'utf8'))
  const rootPackage = JSON.parse(readFileSync(path.join(repoRoot, 'package.json'), 'utf8'))
  assert.equal(stagedPackage.version, rootPackage.version)
  assert.equal(stagedPackage.dependencies, undefined)
  assert.equal(stagedPackage.devDependencies, undefined)
  assert.equal(stagedPackage.private, true)

  assert.equal(
    readFileSync(path.join(stagedCli, 'bin', 'matrix.mjs'), 'utf8'),
    readFileSync(path.join(repoRoot, 'bin', 'matrix.mjs'), 'utf8'),
  )
  assert.deepEqual(
    listMjsFiles(path.join(stagedCli, 'cli')),
    listMjsFiles(path.join(repoRoot, 'cli')),
  )
  assert.equal(
    readFileSync(path.join(stagedCli, 'docs', 'STUDIO_CLI.zh-CN.md'), 'utf8'),
    readFileSync(path.join(repoRoot, 'docs', 'STUDIO_CLI.zh-CN.md'), 'utf8'),
  )
  assert.ok(!existsSync(path.join(stagedCli, 'node_modules')))
  assert.ok(!existsSync(path.join(stagedCli, 'tests')))

  // Refresh staging removes stale files from an earlier packaging pass.
  const staleFile = path.join(stagedCli, 'cli', 'stale.mjs')
  writeFileSync(staleFile, '// stale\n')
  stageCliResources({ root: repoRoot, resourcesDir })
  assert.ok(!existsSync(staleFile))

  const portableDir = path.join(tempRoot, 'Matrix Agent Portable CLI')
  const launcherPath = writeMatrixCmd(portableDir)
  assert.equal(launcherPath, path.join(portableDir, PORTABLE_CLI_LAUNCHER))
  assert.ok(existsSync(launcherPath))
  assert.ok(statSync(launcherPath).size > 0)
  const launcher = readFileSync(launcherPath, 'utf8')
  assert.equal(launcher, renderMatrixCmd())
  assert.match(launcher, /@echo off\r\n/)
  assert.ok(launcher.includes('"%~dp0relay\\node\\node.exe"'))
  assert.ok(launcher.includes('"%~dp0relay\\cli\\bin\\matrix.mjs"'))
  assert.ok(launcher.includes('%*'))
  assert.match(launcher, /exit \/b %ERRORLEVEL%/)
})

test('portable CLI runs help, version and mock status with bundled node and matrix.cmd', async (t) => {
  const tempRoot = mkdtempSync(path.join(os.tmpdir(), 'matrix portable cli '))
  const mock = await startMockServer((request) => {
    if (request.path === '/api/v1/health') {
      return { data: { status: 'nominal', uptimeSec: 7, activeRuns: 0, dbOk: true } }
    }
    if (request.path === '/api/v1/studio/capabilities') {
      return {
        data: {
          protocol: 1,
          features: { reply: true },
          limits: { projects: 20, body: 40000, refs: 50, attachments: 20 },
          catalogRevision: 2,
        },
      }
    }
    return { status: 404, error: { code: 'RESOURCE_NOT_FOUND', message: 'not found' } }
  })
  t.after(async () => {
    await mock.close()
    rmSync(tempRoot, { recursive: true, force: true })
  })

  const resourcesDir = path.join(tempRoot, 'resources')
  stageCliResources({ root: repoRoot, resourcesDir })
  const portableDir = path.join(tempRoot, 'Matrix Agent Portable CLI')
  const relayDir = path.join(portableDir, 'relay')
  mkdirSync(relayDir, { recursive: true })
  cpSync(path.join(resourcesDir, 'cli'), path.join(relayDir, 'cli'), { recursive: true })

  const nodeName = process.platform === 'win32' ? 'node.exe' : 'node'
  const nodeExe = path.join(relayDir, 'node', nodeName)
  mkdirSync(path.dirname(nodeExe), { recursive: true })
  try {
    linkSync(process.execPath, nodeExe)
  } catch {
    copyFileSync(process.execPath, nodeExe)
  }

  const cliEntry = path.join(relayDir, 'cli', 'bin', 'matrix.mjs')
  const outsideCwd = path.join(tempRoot, 'outside cwd')
  mkdirSync(outsideCwd, { recursive: true })
  const rootVersion = JSON.parse(readFileSync(path.join(repoRoot, 'package.json'), 'utf8')).version

  const help = await runProcess(nodeExe, [cliEntry, '--help'], { cwd: outsideCwd })
  assert.equal(help.code, 0, help.stderr)
  assert.match(help.stdout, /status/)
  assert.match(help.stdout, /projects/)
  assert.match(help.stdout, /--base-url/)
  assert.match(help.stdout, /MATRIX_API_TOKEN/)

  const version = await runProcess(nodeExe, [cliEntry, '--version'], { cwd: outsideCwd })
  assert.equal(version.code, 0, version.stderr)
  assert.equal(version.stdout.trim(), `matrix ${rootVersion}`)

  const secret = 'portable-cli-secret-token'
  const status = await runProcess(
    nodeExe,
    [cliEntry, '--base-url', mock.url, '--json', 'status'],
    { cwd: outsideCwd, env: { MATRIX_API_TOKEN: secret } },
  )
  assert.equal(status.code, 0, status.stderr)
  assert.ok(!status.stdout.includes(secret))
  assert.ok(!status.stderr.includes(secret))
  const payload = parseJson(status.stdout)
  assert.equal(payload.ok, true)
  assert.equal(payload.data.cliVersion, rootVersion)
  assert.equal(payload.data.health.status, 'nominal')
  assert.equal(payload.data.capabilities.protocol, 1)
  assert.ok(mock.requests.length >= 2)
  for (const request of mock.requests) {
    assert.equal(request.headers.authorization, `Bearer ${secret}`)
  }

  if (process.platform === 'win32') {
    const cmdPath = writeMatrixCmd(portableDir)
    assert.ok(existsSync(cmdPath))
    const cmdStatus = await runMatrixCmd(
      cmdPath,
      ['--base-url', mock.url, '--json', 'status'],
      { cwd: outsideCwd, env: { MATRIX_API_TOKEN: secret } },
    )
    assert.equal(cmdStatus.code, 0, cmdStatus.stderr)
    assert.ok(!cmdStatus.stdout.includes(secret))
    assert.ok(!cmdStatus.stderr.includes(secret))
    const cmdPayload = parseJson(cmdStatus.stdout)
    assert.equal(cmdPayload.ok, true)
    assert.equal(cmdPayload.data.health.status, 'nominal')
    assert.equal(mock.requests.at(-1).headers.authorization, `Bearer ${secret}`)

    const cmdVersion = await runMatrixCmd(cmdPath, ['--version'], { cwd: outsideCwd })
    assert.equal(cmdVersion.code, 0, cmdVersion.stderr)
    assert.equal(cmdVersion.stdout.trim(), `matrix ${rootVersion}`)
  }
})
