#!/usr/bin/env node
import assert from 'node:assert/strict'
import { spawn, spawnSync } from 'node:child_process'
import { createRequire } from 'node:module'
import {
  existsSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  statSync,
  writeFileSync,
} from 'node:fs'
import net from 'node:net'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..')
const require = createRequire(path.join(root, 'frontend', 'package.json'))
const { chromium } = require('playwright')

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

function option(name) {
  const index = process.argv.indexOf(name)
  if (index < 0) return undefined
  return process.argv[index + 1]
}

const appInput = option('--app')
if (!appInput) {
  console.error(
    'Usage: node tests/e2e/desktop-portable-smoke.mjs --app <extracted-portable-dir> [--out <report-dir>] [--debug-port 9333]',
  )
  process.exit(2)
}

const resolvedInput = path.resolve(appInput)
assert(existsSync(resolvedInput), `portable app path does not exist: ${resolvedInput}`)
const appDir = statSync(resolvedInput).isDirectory() ? resolvedInput : path.dirname(resolvedInput)
const exePath = path.join(appDir, 'Matrix Agent.exe')
const debugPort = Number(option('--debug-port') ?? process.env.RELAY_PORTABLE_DEBUG_PORT ?? 9333)
const apiPort = 4080
const outDir = path.resolve(
  option('--out') ?? path.join(root, 'artifacts', 'desktop', 'verify', 'portable-smoke'),
)
const appDataDir = process.env.APPDATA
  ? path.join(process.env.APPDATA, 'com.matrixrelay.agent')
  : null
const localWebviewDir = process.env.LOCALAPPDATA
  ? path.join(process.env.LOCALAPPDATA, 'com.matrixrelay.agent', 'webview')
  : null

mkdirSync(outDir, { recursive: true })

const report = {
  startedAt: new Date().toISOString(),
  appDir,
  exePath,
  debugPort,
  checks: {},
  runtime: {},
  ui: null,
  window: null,
  screenshots: [],
  pageErrors: [],
  consoleErrors: [],
  failures: [],
  passed: false,
}

function normalizeForCompare(value) {
  return String(value ?? '').replaceAll('\\', '/').toLowerCase()
}

function runPowerShell(script) {
  const encoded = Buffer.from(script, 'utf16le').toString('base64')
  const result = spawnSync(
    'powershell.exe',
    ['-NoProfile', '-NonInteractive', '-EncodedCommand', encoded],
    { encoding: 'utf8', windowsHide: true },
  )
  if (result.status !== 0) {
    throw new Error(
      `PowerShell probe failed (${result.status}): ${result.stderr.trim() || result.stdout.trim()}`,
    )
  }
  return result.stdout.trim()
}

function listNodeProcesses() {
  const raw = runPowerShell(`
[Console]::OutputEncoding = [System.Text.UTF8Encoding]::new($false)
$items = @(Get-CimInstance Win32_Process -Filter "Name='node.exe'" | Select-Object ProcessId,ParentProcessId,ExecutablePath,CommandLine)
ConvertTo-Json -InputObject $items -Depth 3 -Compress
`)
  const parsed = raw ? JSON.parse(raw) : []
  return Array.isArray(parsed) ? parsed : [parsed]
}

function windowState(pid, handle = 0) {
  const resolvedHandle =
    handle > 0
      ? `[IntPtr][int64]${Number(handle)}`
      : `(Get-Process -Id ${Number(pid)} -ErrorAction Stop).MainWindowHandle`
  const raw = runPowerShell(`
[Console]::OutputEncoding = [System.Text.UTF8Encoding]::new($false)
Add-Type @"
using System;
using System.Runtime.InteropServices;
public static class MatrixPortableWindowProbe {
  [DllImport("user32.dll")] public static extern bool IsZoomed(IntPtr hWnd);
  [DllImport("user32.dll")] public static extern bool IsIconic(IntPtr hWnd);
  [DllImport("user32.dll")] public static extern bool ShowWindowAsync(IntPtr hWnd, int nCmdShow);
}
"@
$handle = ${resolvedHandle}
[pscustomobject]@{
  handle = [int64]$handle
  minimized = [MatrixPortableWindowProbe]::IsIconic($handle)
  maximized = [MatrixPortableWindowProbe]::IsZoomed($handle)
} | ConvertTo-Json -Compress
`)
  return JSON.parse(raw)
}

function restoreWindow(pid, handle) {
  runPowerShell(`
Add-Type @"
using System;
using System.Runtime.InteropServices;
public static class MatrixPortableWindowRestore {
  [DllImport("user32.dll")] public static extern bool ShowWindowAsync(IntPtr hWnd, int nCmdShow);
}
"@
$handle = if (${Number(handle)} -gt 0) { [IntPtr][int64]${Number(handle)} } else { (Get-Process -Id ${Number(pid)} -ErrorAction Stop).MainWindowHandle }
[MatrixPortableWindowRestore]::ShowWindowAsync($handle, 9) | Out-Null
`)
}

function isPortOpen(port) {
  return new Promise((resolve) => {
    const socket = net.createConnection({ host: '127.0.0.1', port })
    let settled = false
    const finish = (open) => {
      if (settled) return
      settled = true
      socket.destroy()
      resolve(open)
    }
    socket.once('connect', () => finish(true))
    socket.once('error', () => finish(false))
    socket.setTimeout(600, () => finish(false))
  })
}

function canBindPort(port) {
  return new Promise((resolve) => {
    const server = net.createServer()
    server.once('error', () => resolve(false))
    server.listen(port, '127.0.0.1', () => server.close(() => resolve(true)))
  })
}

async function waitFor(action, timeoutMs, label, intervalMs = 200) {
  const deadline = Date.now() + timeoutMs
  let lastError = null
  while (Date.now() < deadline) {
    try {
      const value = await action()
      if (value) return value
    } catch (error) {
      lastError = error
    }
    await sleep(intervalMs)
  }
  throw new Error(
    `Timed out after ${timeoutMs} ms waiting for ${label}${lastError ? `: ${lastError.message}` : ''}`,
  )
}

async function readableHealth() {
  const response = await fetch(`http://127.0.0.1:${apiPort}/api/v1/health`, {
    signal: AbortSignal.timeout(1200),
  })
  if (!response.ok) return null
  const payload = await response.json()
  if (!payload?.ok || payload?.data?.dbOk !== true) return null
  return payload
}

async function debugEndpointReady() {
  try {
    const response = await fetch(`http://127.0.0.1:${debugPort}/json/version`, {
      signal: AbortSignal.timeout(1200),
    })
    return response.ok
  } catch {
    return false
  }
}

async function findRelayPage(browser) {
  for (const context of browser.contexts()) {
    for (const candidate of context.pages()) {
      if (candidate.url().startsWith(`http://127.0.0.1:${apiPort}`)) return candidate
    }
  }
  return null
}

function recordCheck(name, details = {}) {
  report.checks[name] = { ok: true, ...details }
}

let child = null
let browser = null
let page = null
let stage = 'preflight'
let caught = null
const expectedScript = normalizeForCompare(
  path.join(appDir, 'relay', 'backend', 'scripts', 'start-local.mjs'),
)
const expectedNode = normalizeForCompare(path.join(appDir, 'relay', 'node', 'node.exe'))

function portableNodeProcesses() {
  return listNodeProcesses().filter((entry) =>
    normalizeForCompare(entry.CommandLine).includes(expectedScript),
  )
}

async function main() {
  assert.equal(process.platform, 'win32', 'portable desktop smoke test requires Windows')
  for (const required of [
    exePath,
    path.join(appDir, 'portable.json'),
    path.join(appDir, 'relay', 'backend', 'dist', 'server.js'),
    path.join(appDir, 'relay', 'backend', 'scripts', 'start-local.mjs'),
    path.join(appDir, 'relay', 'backend', 'node_modules', 'fastify', 'package.json'),
    path.join(appDir, 'relay', 'frontend', 'dist', 'index.html'),
    path.join(appDir, 'relay', 'node', 'node.exe'),
  ]) {
    assert.equal(existsSync(required), true, `portable payload is missing ${required}`)
  }
  assert.equal(
    existsSync(path.join(appDir, 'data')) || existsSync(path.join(appDir, 'logs')),
    false,
    'use a fresh extraction for the smoke test; data/ or logs/ already exists',
  )
  report.portableMarker = JSON.parse(readFileSync(path.join(appDir, 'portable.json'), 'utf8'))
  assert.equal(report.portableMarker.portable, true)
  report.appDataBefore = appDataDir ? existsSync(appDataDir) : null
  report.localWebviewBefore = localWebviewDir ? existsSync(localWebviewDir) : null
  assert.equal(await canBindPort(apiPort), true, `port ${apiPort} is already in use`)
  assert.equal(await canBindPort(debugPort), true, `debug port ${debugPort} is already in use`)

  stage = 'launch portable executable'
  const env = { ...process.env }
  for (const name of [
    'RELAY_DESKTOP_DATA_DIR',
    'RELAY_DESKTOP_LOG_DIR',
    'RELAY_DESKTOP_WEBVIEW_DIR',
    'RELAY_DATA_DIR',
    'RELAY_LOGS_DIR',
  ]) {
    delete env[name]
  }
  const existingWebViewArgs = env.WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS?.trim()
  env.WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS = [
    existingWebViewArgs,
    `--remote-debugging-port=${debugPort}`,
  ]
    .filter(Boolean)
    .join(' ')

  child = spawn(exePath, [], {
    cwd: appDir,
    env,
    stdio: ['ignore', 'pipe', 'pipe'],
    windowsHide: false,
  })
  report.runtime.appPid = child.pid
  child.stdout.on('data', (chunk) => {
    report.runtime.stdout = `${report.runtime.stdout ?? ''}${chunk}`.slice(-4000)
  })
  child.stderr.on('data', (chunk) => {
    report.runtime.stderr = `${report.runtime.stderr ?? ''}${chunk}`.slice(-4000)
  })
  child.once('exit', (code, signal) => {
    report.runtime.appExit = { code, signal }
  })

  stage = 'wait for backend health'
  const health = await waitFor(async () => {
    if (report.runtime.appExit) {
      throw new Error(
        `portable app exited early (${JSON.stringify(report.runtime.appExit)}): ${report.runtime.stderr ?? ''}`,
      )
    }
    return readableHealth()
  }, 30_000, 'portable backend health')
  report.runtime.health = health.data
  recordCheck('health', { status: health.data.status, dbOk: health.data.dbOk })

  stage = 'inspect bundled backend process'
  const backendNodes = portableNodeProcesses()
  assert.equal(backendNodes.length, 1, `expected one portable backend Node, found ${backendNodes.length}`)
  const backendNode = backendNodes[0]
  assert.equal(
    normalizeForCompare(backendNode.ExecutablePath),
    expectedNode,
    'backend is not running from the portable relay/node/node.exe',
  )
  assert.equal(
    Number(backendNode.ParentProcessId),
    child.pid,
    'bundled backend is not parented by the portable desktop executable',
  )
  report.runtime.backend = {
    pid: backendNode.ProcessId,
    parentPid: backendNode.ParentProcessId,
    executablePath: backendNode.ExecutablePath,
    commandLine: backendNode.CommandLine,
  }
  recordCheck('bundledNode', { pid: backendNode.ProcessId })

  stage = 'inspect portable data and logs'
  const dataDir = path.join(appDir, 'data')
  const logFile = path.join(appDir, 'logs', 'desktop-backend.log')
  const databaseFile = path.join(dataDir, 'relay.db')
  assert.equal(existsSync(databaseFile), true, `portable database was not created at ${databaseFile}`)
  assert.equal(existsSync(logFile), true, `portable log was not created at ${logFile}`)
  const logTail = await waitFor(() => {
    const content = readFileSync(logFile, 'utf8')
    return content.includes('listening') ? content.slice(-3000) : null
  }, 8000, 'backend listening log')
  report.runtime.dataDir = dataDir
  report.runtime.logFile = logFile
  report.runtime.logBytes = statSync(logFile).size
  report.runtime.logTail = logTail
  report.appDataAfter = appDataDir ? existsSync(appDataDir) : null
  const webviewDir = path.join(appDir, 'webview')
  const webviewEntries = await waitFor(() => {
    if (!existsSync(webviewDir)) return null
    const entries = readdirSync(webviewDir)
    return entries.length > 0 ? entries : null
  }, 15_000, 'portable WebView2 data directory')
  report.localWebviewAfter = localWebviewDir ? existsSync(localWebviewDir) : null
  report.runtime.webviewDir = webviewDir
  report.runtime.webviewEntries = webviewEntries
  if (report.appDataBefore === false) {
    assert.equal(report.appDataAfter, false, 'portable run unexpectedly created AppData state')
  }
  if (report.localWebviewBefore === false) {
    assert.equal(
      report.localWebviewAfter,
      false,
      'portable run unexpectedly created LocalAppData WebView state',
    )
  }
  recordCheck('portableData', {
    dataDir,
    logFile,
    webviewDir,
    webviewEntries: webviewEntries.length,
  })
  recordCheck('noAppData', { before: report.appDataBefore, after: report.appDataAfter })

  stage = 'connect to WebView2'
  await waitFor(debugEndpointReady, 15_000, 'WebView2 remote debugging endpoint')
  browser = await chromium.connectOverCDP(`http://127.0.0.1:${debugPort}`)
  page = await waitFor(
    () => findRelayPage(browser),
    15_000,
    'Matrix Agent page in WebView2',
  )
  page.on('pageerror', (error) => report.pageErrors.push(error.message))
  page.on('console', (message) => {
    if (message.type() === 'error') report.consoleErrors.push(message.text())
  })
  await page.waitForSelector('#bar', { state: 'visible', timeout: 20_000 })
  await page.waitForFunction(
    () =>
      document.body.innerText.trim().length > 30 &&
      window.relayDesktop?.isDesktop === true,
    null,
    { timeout: 20_000 },
  )

  stage = 'verify rendered desktop UI and bridge'
  const ui = await page.evaluate(() => ({
    url: location.href,
    title: document.title,
    bridge: {
      isDesktop: window.relayDesktop?.isDesktop,
      platform: window.relayDesktop?.platform,
      hasMinimize: typeof window.relayDesktop?.minimize === 'function',
      hasToggleMaximize: typeof window.relayDesktop?.toggleMaximize === 'function',
      hasClose: typeof window.relayDesktop?.close === 'function',
      hasSaveTextFile: typeof window.relayDesktop?.saveTextFile === 'function',
      hasNotify: typeof window.relayDesktop?.notify === 'function',
    },
    titlebarCount: document.querySelectorAll('#bar').length,
    titlebarText: document.querySelector('#bar')?.innerText ?? '',
    controlsCount: document.querySelectorAll('#bar .traffic button').length,
    buttonCount: document.querySelectorAll('button').length,
    bodyLength: document.body.innerText.trim().length,
    bodyText: document.body.innerText.trim().slice(0, 1500),
  }))
  report.ui = ui
  assert.equal(ui.url.split('#')[0], `http://127.0.0.1:${apiPort}/`)
  assert.match(ui.url, /#\/conversations/)
  assert.equal(ui.bridge.isDesktop, true)
  assert.equal(ui.bridge.platform, 'windows')
  assert.equal(ui.bridge.hasMinimize, true)
  assert.equal(ui.bridge.hasToggleMaximize, true)
  assert.equal(ui.bridge.hasClose, true)
  assert.equal(ui.bridge.hasSaveTextFile, true)
  assert.equal(ui.bridge.hasNotify, true)
  assert.equal(ui.titlebarCount, 1)
  assert.match(ui.titlebarText, /Matrix/i)
  assert.equal(ui.controlsCount, 3)
  assert.ok(ui.buttonCount >= 3)
  assert.ok(ui.bodyLength > 100, 'rendered UI text is unexpectedly short')
  recordCheck('webviewBridge', {
    url: ui.url,
    title: ui.title,
    controls: ui.controlsCount,
    buttons: ui.buttonCount,
    bodyLength: ui.bodyLength,
  })

  const screenshotPath = path.join(outDir, 'portable-ui.png')
  await page.screenshot({ path: screenshotPath })
  report.screenshots.push(path.relative(root, screenshotPath))
  recordCheck('screenshot', { file: path.relative(root, screenshotPath) })

  stage = 'verify window controls through IPC'
  const initial = windowState(child.pid)
  assert.ok(initial.handle, 'desktop window handle is missing')
  assert.equal(initial.maximized, false)
  assert.equal(initial.minimized, false)
  const windowHandle = initial.handle
  report.window = { initial, handle: windowHandle }

  await page.locator('#bar .traffic button[data-name="max"]').click()
  await sleep(700)
  report.window.maximized = windowState(child.pid, windowHandle)
  assert.equal(report.window.maximized.maximized, true, 'maximize button did not maximize window')

  await page.locator('#bar .traffic button[data-name="max"]').click()
  await sleep(700)
  report.window.restored = windowState(child.pid, windowHandle)
  assert.equal(report.window.restored.maximized, false, 'restore button did not restore window')

  await page.locator('#bar .traffic button[data-name="min"]').click()
  await sleep(700)
  report.window.minimized = windowState(child.pid, windowHandle)
  assert.equal(report.window.minimized.minimized, true, 'minimize button did not minimize window')

  restoreWindow(child.pid, windowHandle)
  await sleep(700)
  report.window.restoredFromMinimize = windowState(child.pid, windowHandle)
  assert.equal(report.window.restoredFromMinimize.minimized, false, 'window did not restore')
  recordCheck('windowControls')

  stage = 'close through titlebar and verify cleanup'
  await page.locator('#bar .traffic button[data-name="close"]').click({ noWaitAfter: true }).catch((error) => {
    if (!report.runtime.appExit) throw error
  })
  const appExit = await waitFor(
    () => report.runtime.appExit,
    15_000,
    'desktop process exit after close button',
  )
  assert.equal(appExit.code, 0, `desktop exited with ${JSON.stringify(appExit)}`)
  recordCheck('closeButton', appExit)

  await waitFor(async () => !(await isPortOpen(apiPort)), 10_000, 'port 4080 release')
  await waitFor(
    () => portableNodeProcesses().length === 0,
    10_000,
    'bundled backend process exit',
  )
  report.runtime.portReleased = true
  report.runtime.backendStopped = true
  recordCheck('cleanup', { portReleased: true, backendStopped: true })
  assert.equal(existsSync(databaseFile), true, 'portable database disappeared after close')
  assert.equal(existsSync(logFile), true, 'portable log disappeared after close')
  assert.deepEqual(report.pageErrors, [], `page errors: ${report.pageErrors.join(' | ')}`)
  recordCheck('noPageErrors')
  report.finishedAt = new Date().toISOString()
  report.passed = true
}

function cleanupProcesses() {
  if (child && !report.runtime.appExit) {
    spawnSync('taskkill', ['/PID', String(child.pid), '/T', '/F'], {
      stdio: 'ignore',
      windowsHide: true,
    })
  }
  try {
    for (const entry of portableNodeProcesses()) {
      spawnSync('taskkill', ['/PID', String(entry.ProcessId), '/T', '/F'], {
        stdio: 'ignore',
        windowsHide: true,
      })
    }
  } catch {
  }
}

try {
  await main()
} catch (error) {
  caught = error
  report.failures.push({
    stage,
    message: error.message,
    stack: error.stack,
  })
  if (page) {
    const failureShot = path.join(outDir, 'portable-ui-failure.png')
    try {
      await page.screenshot({ path: failureShot })
      report.screenshots.push(path.relative(root, failureShot))
    } catch {
    }
  }
} finally {
  cleanupProcesses()
  report.finishedAt = new Date().toISOString()
  const reportPath = path.join(outDir, 'portable-smoke-report.json')
  writeFileSync(reportPath, `${JSON.stringify(report, null, 2)}\n`, 'utf8')
  report.reportPath = reportPath
}

if (caught) {
  console.error(`[portable-smoke] FAILED at ${stage}: ${caught.message}`)
  console.error(`[portable-smoke] report: ${report.reportPath}`)
  process.exit(1)
}

console.log(
  `[portable-smoke] PASS app=${path.relative(root, appDir)} backendPid=${report.runtime.backend.pid} screenshot=${report.screenshots[0]}`,
)
console.log(`[portable-smoke] report: ${path.relative(root, report.reportPath)}`)
