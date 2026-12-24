#!/usr/bin/env node
// Reusable acceptance test for Matrix Agent portable single-instance behavior.
// No messages are sent, no models are called, no user config/credentials are
// modified. It only runs explicit portable app copies and a loopback fake 4080
// health server to verify occupied-port handling.
//
// Usage:
//   node tests/e2e/desktop-portable-single-instance.mjs \
//     --app <extracted-portable-dir> \
//     [--other-app <different-extracted-copy-dir>] \
//     [--out <report-dir>] [--debug-port 9440]
import assert from 'node:assert/strict'
import { spawn, spawnSync } from 'node:child_process'
import { createRequire } from 'node:module'
import { existsSync, mkdirSync, writeFileSync } from 'node:fs'
import http from 'node:http'
import net from 'node:net'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..')
const require = createRequire(path.join(ROOT, 'frontend', 'package.json'))
const { chromium } = require('playwright')

const API_PORT = 4080
const BASE_URL = `http://127.0.0.1:${API_PORT}`
const API_URL = `${BASE_URL}/api/v1`

function option(name) {
  const index = process.argv.indexOf(name)
  if (index < 0) return undefined
  return process.argv[index + 1]
}

const appInput = option('--app')
if (!appInput) {
  console.error(
    'Usage: node tests/e2e/desktop-portable-single-instance.mjs --app <portable-dir> [--other-app <other-portable-dir>] [--out <dir>] [--debug-port 9440]',
  )
  process.exit(2)
}

const appDir = path.resolve(appInput)
const otherInput = option('--other-app')
const otherAppDir = otherInput ? path.resolve(otherInput) : null
const debugPort = Number(option('--debug-port') ?? 9440)
const otherDebugPort = debugPort + 1
const outDir = path.resolve(
  option('--out') ?? path.join(os.tmpdir(), 'matrix-agent-single-instance', `run-${Date.now()}`),
)
const DRAFT = 'SI-DRAFT-KEEP-7419'
mkdirSync(outDir, { recursive: true })

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

async function waitFor(fn, label, timeout = 15000, interval = 150) {
  const deadline = Date.now() + timeout
  let lastError = null
  while (Date.now() < deadline) {
    try {
      const value = await fn()
      if (value) return value
    } catch (error) {
      lastError = error
    }
    await sleep(interval)
  }
  throw new Error(`Timed out waiting for ${label}${lastError ? `: ${lastError.message ?? lastError}` : ''}`)
}

function normalize(value) {
  return String(value ?? '').replaceAll('\\', '/').toLowerCase()
}

function canBindPort(port) {
  return new Promise((resolvePort) => {
    const server = net.createServer()
    server.once('error', () => resolvePort(false))
    server.listen(port, '127.0.0.1', () => server.close(() => resolvePort(true)))
  })
}

function isPortOpen(port) {
  return new Promise((resolvePort) => {
    const socket = net.createConnection({ host: '127.0.0.1', port })
    let settled = false
    const finish = (open) => {
      if (settled) return
      settled = true
      socket.destroy()
      resolvePort(open)
    }
    socket.once('connect', () => finish(true))
    socket.once('error', () => finish(false))
    socket.setTimeout(600, () => finish(false))
  })
}

function runPowerShell(script, extraEnv = {}) {
  const encoded = Buffer.from(script, 'utf16le').toString('base64')
  const result = spawnSync(
    'powershell.exe',
    ['-NoProfile', '-NonInteractive', '-EncodedCommand', encoded],
    { encoding: 'utf8', windowsHide: true, timeout: 20000, env: { ...process.env, ...extraEnv } },
  )
  if (result.status !== 0) {
    throw new Error(
      `PowerShell probe failed (${result.status}): ${String(result.stderr || '').trim() || String(result.stdout || '').trim()}`,
    )
  }
  return String(result.stdout || '').trim()
}

const WIN_PROBE = String.raw`
$ErrorActionPreference = 'Stop'
[Console]::OutputEncoding = [System.Text.UTF8Encoding]::new($false)
Add-Type @"
using System;
using System.Text;
using System.Collections.Generic;
using System.Runtime.InteropServices;
public static class SiProbe {
  [StructLayout(LayoutKind.Sequential)]
  public struct RECT { public int Left; public int Top; public int Right; public int Bottom; }
  [StructLayout(LayoutKind.Sequential)]
  public struct POINT { public int X; public int Y; }
  [StructLayout(LayoutKind.Sequential)]
  public struct WINDOWPLACEMENT {
    public int length; public int flags; public int showCmd; public POINT minPosition; public POINT maxPosition; public RECT normalPosition;
  }
  public delegate bool EnumWindowsProc(IntPtr hWnd, IntPtr lParam);
  [DllImport("user32.dll")] public static extern bool EnumWindows(EnumWindowsProc cb, IntPtr lParam);
  [DllImport("user32.dll")] public static extern uint GetWindowThreadProcessId(IntPtr hWnd, out uint pid);
  [DllImport("user32.dll")] public static extern bool IsWindowVisible(IntPtr hWnd);
  [DllImport("user32.dll", CharSet = CharSet.Unicode)] public static extern int GetWindowText(IntPtr hWnd, StringBuilder text, int max);
  [DllImport("user32.dll", CharSet = CharSet.Unicode)] public static extern int GetWindowTextLength(IntPtr hWnd);
  [DllImport("user32.dll", CharSet = CharSet.Unicode)] public static extern int GetClassName(IntPtr hWnd, StringBuilder text, int max);
  [DllImport("user32.dll")] public static extern IntPtr GetWindow(IntPtr hWnd, uint cmd);
  [DllImport("user32.dll")] public static extern bool IsIconic(IntPtr hWnd);
  [DllImport("user32.dll")] public static extern bool IsZoomed(IntPtr hWnd);
  [DllImport("user32.dll")] public static extern bool ShowWindow(IntPtr hWnd, int nCmdShow);
  [DllImport("user32.dll")] public static extern bool GetWindowRect(IntPtr hWnd, out RECT rect);
  [DllImport("user32.dll")] public static extern bool GetWindowPlacement(IntPtr hWnd, ref WINDOWPLACEMENT placement);
  [DllImport("user32.dll")] public static extern IntPtr GetForegroundWindow();
  public static string TitleOf(IntPtr h) {
    int len = GetWindowTextLength(h);
    if (len <= 0) return "";
    var sb = new StringBuilder(len + 1);
    GetWindowText(h, sb, sb.Capacity);
    return sb.ToString();
  }
  public static string ClassOf(IntPtr h) {
    var sb = new StringBuilder(256);
    GetClassName(h, sb, sb.Capacity);
    return sb.ToString();
  }
}
"@
$targetPid = [int]$env:SI_TEST_PID
$action = [string]$env:SI_TEST_ACTION
$proc = Get-Process -Id $targetPid -ErrorAction SilentlyContinue
if (-not $proc) {
  Write-Output (@{ ok = $false; error = 'process_not_found'; pid = $targetPid } | ConvertTo-Json -Compress)
  exit 0
}
$candidates = @()
$raw = [System.Collections.ArrayList]::new()
[void][SiProbe]::EnumWindows({ param($h, $l)
  $wpid = 0
  [void][SiProbe]::GetWindowThreadProcessId($h, [ref]$wpid)
  if ($wpid -eq $targetPid) {
    $rect = New-Object SiProbe+RECT
    $hasRect = [SiProbe]::GetWindowRect($h, [ref]$rect)
    [void]$raw.Add([pscustomobject]@{
      handle = $h.ToInt64()
      visible = [SiProbe]::IsWindowVisible($h)
      title = [SiProbe]::TitleOf($h)
      className = [SiProbe]::ClassOf($h)
      owned = ([SiProbe]::GetWindow($h, 4) -ne [IntPtr]::Zero)
      rect = if ($hasRect) { @{ left = $rect.Left; top = $rect.Top; right = $rect.Right; bottom = $rect.Bottom; width = $rect.Right - $rect.Left; height = $rect.Bottom - $rect.Top } } else { $null }
    })
  }
  return $true
}, [IntPtr]::Zero)
$candidates = @($raw)
$chosen = $candidates | Where-Object { $_.visible -and -not $_.owned -and $_.className -eq 'Tauri Window' } | Select-Object -First 1
if (-not $chosen) { $chosen = $candidates | Where-Object { $_.visible -and -not $_.owned -and $_.title -eq 'Matrix Agent' -and $_.className -ne '#32770' } | Select-Object -First 1 }
if (-not $chosen) { $chosen = $candidates | Where-Object { $_.visible -and -not $_.owned -and $_.title.Length -gt 0 } | Select-Object -First 1 }
$h = if ($chosen) { [IntPtr]$chosen.handle } else { [IntPtr]::Zero }
if ($action -eq 'restore' -and $h -ne [IntPtr]::Zero) {
  [void][SiProbe]::ShowWindow($h, 9)
  Start-Sleep -Milliseconds 300
}
$rect = New-Object SiProbe+RECT
$hasRect = $false
if ($h -ne [IntPtr]::Zero) { $hasRect = [SiProbe]::GetWindowRect($h, [ref]$rect) }
$wp = New-Object SiProbe+WINDOWPLACEMENT
$wp.length = [System.Runtime.InteropServices.Marshal]::SizeOf($wp)
$hasWp = $false
if ($h -ne [IntPtr]::Zero) { $hasWp = [SiProbe]::GetWindowPlacement($h, [ref]$wp) }
$dialogs = @($candidates | Where-Object { $_.visible -and $_.className -eq '#32770' } | ForEach-Object { @{ handle = $_.handle; title = $_.title; className = $_.className; rect = $_.rect } })
$out = [ordered]@{
  ok = $true
  pid = $targetPid
  foregroundHandle = [SiProbe]::GetForegroundWindow().ToInt64()
  handle = $h.ToInt64()
  title = if ($h -ne [IntPtr]::Zero) { [SiProbe]::TitleOf($h) } else { '' }
  className = if ($h -ne [IntPtr]::Zero) { [SiProbe]::ClassOf($h) } else { '' }
  visible = if ($h -ne [IntPtr]::Zero) { [SiProbe]::IsWindowVisible($h) } else { $false }
  minimized = if ($h -ne [IntPtr]::Zero) { [SiProbe]::IsIconic($h) } else { $false }
  maximized = if ($h -ne [IntPtr]::Zero) { [SiProbe]::IsZoomed($h) } else { $false }
  showCmd = if ($hasWp) { $wp.showCmd } else { $null }
  rect = if ($hasRect) { @{ left = $rect.Left; top = $rect.Top; right = $rect.Right; bottom = $rect.Bottom; width = $rect.Right - $rect.Left; height = $rect.Bottom - $rect.Top } } else { $null }
  dialogs = $dialogs
  candidates = @($candidates | ForEach-Object { @{ handle = $_.handle; visible = $_.visible; title = $_.title; className = $_.className; owned = $_.owned } })
}
Write-Output ($out | ConvertTo-Json -Compress -Depth 6)
`

function winQuery(pid, action = 'query') {
  const raw = runPowerShell(WIN_PROBE, { SI_TEST_PID: String(pid), SI_TEST_ACTION: action })
  return JSON.parse(raw.split(/\r?\n/).filter(Boolean).at(-1))
}

function postClose(handle) {
  const script = String.raw`
[Console]::OutputEncoding = [System.Text.UTF8Encoding]::new($false)
Add-Type @"
using System;
using System.Runtime.InteropServices;
public static class SiPost {
  [DllImport("user32.dll")] public static extern bool PostMessageW(IntPtr hWnd, uint msg, IntPtr wParam, IntPtr lParam);
}
"@
$ok = [SiPost]::PostMessageW([IntPtr]([long]$env:SI_TEST_HANDLE), 0x0010, [IntPtr]::Zero, [IntPtr]::Zero)
Write-Output "posted=$ok"
`
  return runPowerShell(script, { SI_TEST_HANDLE: String(handle) })
}

function captureWindow(handle, file) {
  const script = String.raw`
[Console]::OutputEncoding = [System.Text.UTF8Encoding]::new($false)
Add-Type -AssemblyName System.Drawing
Add-Type @"
using System;
using System.Runtime.InteropServices;
public static class SiCap {
  [StructLayout(LayoutKind.Sequential)] public struct RECT { public int Left; public int Top; public int Right; public int Bottom; }
  [DllImport("user32.dll")] public static extern bool SetProcessDPIAware();
  [DllImport("user32.dll")] public static extern bool GetWindowRect(IntPtr hWnd, out RECT rect);
  [DllImport("user32.dll")] public static extern bool PrintWindow(IntPtr hwnd, IntPtr hdcBlt, uint nFlags);
}
"@
try {
  [void][SiCap]::SetProcessDPIAware()
  $h = [IntPtr]([long]$env:SI_CAP_HANDLE)
  $r = New-Object SiCap+RECT
  if (-not [SiCap]::GetWindowRect($h, [ref]$r)) { throw 'GetWindowRect failed' }
  $w = $r.Right - $r.Left; $hgt = $r.Bottom - $r.Top
  $bmp = New-Object System.Drawing.Bitmap($w, $hgt)
  $g = [System.Drawing.Graphics]::FromImage($bmp)
  $hdc = $g.GetHdc()
  $ok = [SiCap]::PrintWindow($h, $hdc, 2)
  $g.ReleaseHdc($hdc)
  $g.Dispose()
  $bmp.Save($env:SI_CAP_FILE, [System.Drawing.Imaging.ImageFormat]::Png)
  $bmp.Dispose()
  Write-Output ("ok=$ok size=" + $w + "x" + $hgt)
} catch { Write-Output "error: $($_.Exception.Message)" }
`
  try {
    return runPowerShell(script, {
      SI_CAP_HANDLE: String(handle),
      SI_CAP_FILE: file,
    })
  } catch (error) {
    return `error: ${error?.message || error}`
  }
}

function listProcesses(name) {
  const raw = runPowerShell(`
[Console]::OutputEncoding = [System.Text.UTF8Encoding]::new($false)
$items = @(Get-CimInstance Win32_Process -Filter "Name='${name}'" | Select-Object ProcessId,ParentProcessId,ExecutablePath,CommandLine)
ConvertTo-Json -InputObject @($items) -Depth 3 -Compress
`)
  const parsed = JSON.parse(raw || '[]')
  return Array.isArray(parsed) ? parsed : parsed ? [parsed] : []
}

const listAgents = () => listProcesses('Matrix Agent.exe')
const listNodes = () => listProcesses('node.exe')
const listWebviews = () => listProcesses('msedgewebview2.exe')

function ownBackends(dir) {
  const prefix = normalize(path.join(dir, 'relay', 'backend'))
  return listNodes().filter((p) => normalize(p.CommandLine).includes(prefix))
}

function ownWebviews(dir) {
  const prefix = normalize(path.join(dir, 'webview'))
  return listWebviews().filter((p) => normalize(p.CommandLine).includes(prefix))
}

function ownAgents(dir) {
  return listAgents().filter((p) => normalize(p.ExecutablePath).includes(normalize(dir)))
}

function buildChildEnv(dir, label, { debugPortOverride = null } = {}) {
  const env = { ...process.env }
  for (const key of Object.keys(env)) {
    if (
      key.startsWith('RELAY_') ||
      key === 'WEBVIEW2_USER_DATA_FOLDER' ||
      key === 'WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS' ||
      key.startsWith('MATRIX_STUDIO_KEY_') ||
      key.startsWith('MATRIX_STUDIO_URL_')
    ) {
      delete env[key]
    }
  }
  const tmpDir = path.join(outDir, `tmp-${label}`)
  mkdirSync(tmpDir, { recursive: true })
  const worktrees = path.join(dir, 'data', 'worktrees')
  env.RELAY_WORKTREES_ROOT = worktrees
  env.RELAY_ALLOWED_WORKTREE_ROOTS = worktrees
  env.TMP = tmpDir
  env.TEMP = tmpDir
  env.TMPDIR = tmpDir
  if (debugPortOverride) {
    env.WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS = `--remote-debugging-port=${debugPortOverride}`
  }
  return env
}

async function connectUi(port) {
  await waitFor(async () => {
    try {
      const r = await fetch(`http://127.0.0.1:${port}/json/version`, { signal: AbortSignal.timeout(1200) })
      return r.ok
    } catch {
      return false
    }
  }, `CDP ${port}`, 20000)
  const browser = await chromium.connectOverCDP(`http://127.0.0.1:${port}`)
  const page = await waitFor(() => {
    for (const context of browser.contexts()) {
      for (const candidate of context.pages()) {
        if (candidate.url().startsWith(BASE_URL)) return candidate
      }
    }
    return null
  }, 'Matrix Agent page', 15000)
  page.setDefaultTimeout(20000)
  await page.waitForSelector('#bar', { state: 'visible', timeout: 20000 })
  await page.waitForFunction(
    () => document.body.innerText.trim().length > 30 && window.relayDesktop?.isDesktop === true,
    null,
    { timeout: 30000 },
  )
  return { browser, page }
}

function trackChild(child) {
  const record = {
    child,
    pid: child.pid,
    stdout: '',
    stderr: '',
    exit: null,
    exitPromise: null,
  }
  child.stdout?.on('data', (chunk) => {
    record.stdout = `${record.stdout}${chunk}`.slice(-8000)
  })
  child.stderr?.on('data', (chunk) => {
    record.stderr = `${record.stderr}${chunk}`.slice(-8000)
  })
  child.once('error', (error) => {
    record.spawnError = String(error?.stack || error)
  })
  record.exitPromise = new Promise((resolve) => {
    child.once('exit', (code, signal) => {
      record.exit = { code, signal }
      resolve(record.exit)
    })
  })
  return record
}

async function waitExit(record, timeout, label) {
  const deadline = Date.now() + timeout
  while (Date.now() < deadline) {
    if (record.exit) return record.exit
    await sleep(100)
  }
  throw new Error(`Timed out waiting for ${label} exit (pid=${record.pid})`)
}

async function launchApp(dir, label, port) {
  const exe = path.join(dir, 'Matrix Agent.exe')
  const rec = trackChild(
    spawn(exe, [], {
      cwd: dir,
      env: buildChildEnv(dir, label, { debugPortOverride: port }),
      stdio: ['ignore', 'pipe', 'pipe'],
      windowsHide: false,
    }),
  )
  const health = await waitFor(
    async () => {
      if (rec.spawnError) throw new Error(rec.spawnError)
      if (rec.exit) throw new Error(`${label} exited early ${JSON.stringify(rec.exit)}: ${rec.stderr}`)
      try {
        const r = await fetch(`${API_URL}/health`, { signal: AbortSignal.timeout(1200) })
        if (!r.ok) return null
        const payload = await r.json()
        return payload?.ok === true && payload?.data?.dbOk === true ? payload : null
      } catch {
        return null
      }
    },
    `${label} health`,
    30000,
  )
  const { browser, page } = await connectUi(port)
  return { dir, label, exe, record: rec, pid: rec.pid, browser, page, health }
}

async function waitBackendPid(dir) {
  const backend = await waitFor(() => {
    const own = ownBackends(dir)
    return own.length === 1 ? own[0] : null
  }, 'own backend process', 15000)
  return Number(backend.ProcessId)
}

async function closeApp(app) {
  const clickedAt = new Date().toISOString()
  await app.page
    .locator('#bar .traffic button[data-name="close"]')
    .click({ noWaitAfter: true })
    .catch((error) => {
      if (!app.record.exit) throw error
    })
  const exit = await waitExit(app.record, 15000, `${app.label} close`)
  await waitFor(async () => (await canBindPort(API_PORT)) && !(await isPortOpen(API_PORT)), '4080 release', 8000)
  await waitFor(() => ownBackends(app.dir).length === 0, 'own backend cleanup', 8000)
  await waitFor(() => ownWebviews(app.dir).length === 0, 'own webview cleanup', 8000)
  assert.equal(ownAgents(app.dir).length, 0, `${app.label} still has own Matrix Agent process`)
  await app.browser?.close().catch(() => {})
  return { clickedAt, exit }
}

async function typedDraft(page) {
  await page.locator('#message').click()
  await page.keyboard.type(DRAFT)
  await sleep(350)
  assert.equal(await page.locator('#message').inputValue(), DRAFT)
  const stored = await page.evaluate(() => JSON.parse(localStorage.getItem('relay.studio.ui.drafts.v2') || '{}'))
  return Object.values(stored).some((entry) => entry?.body === DRAFT)
}

async function spawnNoUi(dir, label) {
  const exe = path.join(dir, 'Matrix Agent.exe')
  const tmpLabel = `${label}-${Date.now()}`
  return trackChild(
    spawn(exe, [], {
      cwd: dir,
      env: buildChildEnv(dir, tmpLabel),
      stdio: ['ignore', 'pipe', 'pipe'],
      windowsHide: false,
    }),
  )
}

const report = {
  startedAt: new Date().toISOString(),
  appDir,
  otherAppDir,
  debugPort,
  draft: DRAFT,
  outDir,
  checks: [],
  artifacts: [],
  passed: false,
}

function recordCheck(id, name, fn) {
  return (async () => {
    const entry = { id, name, status: 'FAIL', startedAt: new Date().toISOString() }
    const t0 = Date.now()
    try {
      const detail = (await fn()) ?? {}
      entry.status = detail.status ?? 'PASS'
      entry.detail = detail.detail ?? detail
    } catch (error) {
      entry.status = 'FAIL'
      entry.error = String(error?.stack || error?.message || error)
    }
    entry.ms = Date.now() - t0
    report.checks.push(entry)
    writeFileSync(path.join(outDir, 'single-instance-report.json'), JSON.stringify(report, null, 2), 'utf8')
    console.log(`[single-instance] ${entry.status} ${id} ${name}`)
    if (entry.status === 'FAIL') console.error(entry.error || JSON.stringify(entry.detail))
    return entry
  })()
}

function artifact(kind, file, detail) {
  report.artifacts.push({ kind, path: file, detail, at: new Date().toISOString() })
  writeFileSync(path.join(outDir, 'single-instance-report.json'), JSON.stringify(report, null, 2), 'utf8')
}

const cleanupPids = new Set()
let activeApp = null
let activeBrowser = null
let fakeServer = null

try {
  await recordCheck('SI-00', '预检：4080/调试端口空闲，无本副本残留 Matrix Agent/后端/WebView', async () => {
    assert.equal(await canBindPort(API_PORT), true, '4080 not bindable')
    assert.equal(await isPortOpen(API_PORT), false, '4080 already listening')
    assert.equal(await canBindPort(debugPort), true, `debug port ${debugPort} busy`)
    assert.equal(await canBindPort(otherDebugPort), true, `debug port ${otherDebugPort} busy`)
    assert.equal(ownAgents(appDir).length, 0)
    assert.equal(ownBackends(appDir).length, 0)
    assert.equal(ownWebviews(appDir).length, 0)
    if (otherAppDir) {
      assert.notEqual(normalize(otherAppDir), normalize(appDir), '--other-app must be a different directory')
      assert.equal(ownAgents(otherAppDir).length, 0)
      assert.equal(ownBackends(otherAppDir).length, 0)
      assert.equal(ownWebviews(otherAppDir).length, 0)
    }
    return { detail: { bind4080: true, open4080: false, debugPort, otherDebugPort, unrelatedMatrixAgentsObserved: listAgents().length } }
  })

  await recordCheck('SI-01', '首启固定窗口、输入草稿并可最小化', async () => {
    activeApp = await launchApp(appDir, 'a-first', debugPort)
    cleanupPids.add(activeApp.pid)
    const backendPid = await waitBackendPid(appDir)
    const hasDraft = await typedDraft(activeApp.page)
    assert.equal(hasDraft, true, 'draft not stored in localStorage')
    const w0 = winQuery(activeApp.pid)
    assert.equal(w0.visible, true)
    assert.equal(w0.className, 'Tauri Window')
    assert.equal(w0.minimized, false)
    await activeApp.page.locator('#bar .traffic button[data-name="min"]').click()
    const minimized = await waitFor(() => {
      const w = winQuery(activeApp.pid)
      return w.minimized === true ? w : null
    }, 'window minimized', 5000)
    const shot = path.join(outDir, '01-minimized-first.png')
    await activeApp.page.screenshot({ path: shot }).catch(() => {})
    return {
      detail: {
        pid: activeApp.pid,
        backendPid,
        health: activeApp.health,
        windowBefore: w0,
        minimizedWindow: minimized,
        draftStored: hasDraft,
        backendCount: ownBackends(appDir).length,
        webviewCount: ownWebviews(appDir).length,
      },
    }
  })

  await recordCheck('SI-02', '同副本第二次启动：在创建后端/WebView 前被拦截，还原最小化窗口、激活焦点、正常退出 0', async () => {
    const before = {
      backendPid: await waitBackendPid(appDir),
      backendCount: ownBackends(appDir).length,
      webviewCount: ownWebviews(appDir).length,
      window: winQuery(activeApp.pid),
    }
    assert.equal(before.window.minimized, true)
    const second = await spawnNoUi(appDir, 'a-second')
    cleanupPids.add(second.pid)
    const restored = await waitFor(() => {
      const w = winQuery(activeApp.pid)
      return w.minimized === false && w.visible === true ? w : null
    }, 'first window restored by second launch', 10000).catch(() => null)
    const exit = await waitExit(second, 10000, 'second instance')
    assert.deepEqual(exit, { code: 0, signal: null }, `second instance exit not clean: ${JSON.stringify(exit)} stderr=${second.stderr}`)
    assert.ok(!/panicked|Failed to setup|WebView2 error/i.test(second.stderr), `second instance stderr indicates crash: ${second.stderr}`)
    assert.ok(restored, `first window was not restored (state now: ${JSON.stringify(winQuery(activeApp.pid))})`)
    const after = {
      backendPid: await waitBackendPid(appDir),
      backendCount: ownBackends(appDir).length,
      webviewCount: ownWebviews(appDir).length,
      agents: ownAgents(appDir).map((p) => Number(p.ProcessId)),
      window: winQuery(activeApp.pid),
      draftValue: await activeApp.page.locator('#message').inputValue(),
      healthOk: (await (await fetch(`${API_URL}/health`)).json())?.ok === true,
    }
    assert.equal(after.backendPid, before.backendPid, 'second instance spawned/changed backend')
    assert.equal(after.backendCount, 1, 'second instance spawned a backend')
    assert.equal(after.webviewCount, before.webviewCount, 'second instance spawned webview processes')
    assert.deepEqual(after.agents, [activeApp.pid], 'unexpected leftover Matrix Agent process')
    assert.equal(after.window.minimized, false)
    assert.equal(after.window.visible, true)
    assert.equal(after.window.handle, before.window.handle, 'main window handle changed')
    assert.equal(after.draftValue, DRAFT, 'draft changed by second launch')
    assert.equal(after.healthOk, true, 'first instance health degraded')
    const shot = path.join(outDir, '02-restored-by-second-launch.png')
    await activeApp.page.screenshot({ path: shot }).catch(() => {})
    artifact('screenshot', shot, 'first instance restored after second launch')
    return {
      detail: {
        secondPid: second.pid,
        secondExit: exit,
        secondStderr: second.stderr,
        secondStdout: second.stdout,
        before,
        restoredWindow: restored,
        after,
        foregroundMatched: after.window.foregroundHandle === after.window.handle,
      },
    }
  })

  await recordCheck('SI-03', '关闭第一实例：退出码 0、4080 释放、无残留本副本进程', async () => {
    const app = activeApp
    const result = await closeApp(app)
    assert.deepEqual(result.exit, { code: 0, signal: null })
    cleanupPids.delete(app.pid)
    activeApp = null
    assert.equal(await isPortOpen(API_PORT), false)
    assert.equal(ownAgents(appDir).length, 0)
    assert.equal(ownBackends(appDir).length, 0)
    assert.equal(ownWebviews(appDir).length, 0)
    return { detail: { ...result, port4080Open: await isPortOpen(API_PORT), port4080Bindable: await canBindPort(API_PORT) } }
  })

  await recordCheck('SI-04', '退出后重开同副本：无遗留锁，正常启动并恢复草稿', async () => {
    activeApp = await launchApp(appDir, 'a-reopen', debugPort)
    cleanupPids.add(activeApp.pid)
    await sleep(300)
    const value = await activeApp.page.locator('#message').inputValue()
    assert.equal(value, DRAFT, `draft not restored after reopen: ${JSON.stringify(value)}`)
    assert.equal(await isPortOpen(API_PORT), true)
    const backendPid = await waitBackendPid(appDir)
    const shot = path.join(outDir, '03-reopened-draft-restored.png')
    await activeApp.page.screenshot({ path: shot }).catch(() => {})
    artifact('screenshot', shot, 'same copy reopened after exit with draft restored')
    return { detail: { pid: activeApp.pid, backendPid, draftRestored: value === DRAFT, health: activeApp.health } }
  })

  await recordCheck('SI-05', '4080 被其它程序占用（即使伪造健康响应）：中文提示后正常退出、不复用、不创建后端/WebView、无 panic', async () => {
    // Close A first so next launch is the first instance of its copy.
    const previous = activeApp
    if (previous) {
      await closeApp(previous)
      cleanupPids.delete(previous.pid)
      activeApp = null
    }
    const requests = []
    fakeServer = http.createServer((req, res) => {
      requests.push({ method: req.method, url: req.url })
      res.writeHead(200, { 'Content-Type': 'application/json' })
      res.end(JSON.stringify({ ok: true, data: { status: 'nominal', uptimeSec: 1, activeRuns: 0, dbOk: true } }))
    })
    await new Promise((resolve, reject) => {
      fakeServer.once('error', reject)
      fakeServer.listen(API_PORT, '127.0.0.1', resolve)
    })
    let detail = null
    let proc = null
    try {
      const before = {
        backendCount: ownBackends(appDir).length,
        webviewCount: ownWebviews(appDir).length,
      }
      proc = await spawnNoUi(appDir, 'a-occupied')
      cleanupPids.add(proc.pid)
      const dialog = await waitFor(() => {
        if (proc.exit) throw new Error(`app exited before showing occupied-port dialog: ${JSON.stringify(proc.exit)} stderr=${proc.stderr}`)
        const w = winQuery(proc.pid)
        const d = (w.dialogs || [])[0]
        return d ? { ...w, dialog: d } : null
      }, 'occupied-port Chinese dialog', 15000)
      await sleep(300)
      assert.ok(proc.stderr.includes(`端口 ${API_PORT}`), `stderr missing Chinese port message: ${proc.stderr}`)
      assert.ok(proc.stderr.includes('已被其他程序或另一个副本占用'), `stderr missing occupied wording: ${proc.stderr}`)
      assert.ok(proc.stderr.includes('不会复用'), `stderr missing no-reuse wording: ${proc.stderr}`)
      assert.ok(!/panicked|Failed to setup|WebView2 error/i.test(proc.stderr), `panic/crash text in stderr: ${proc.stderr}`)
      assert.equal(ownBackends(appDir).length, before.backendCount, 'app spawned backend despite occupied port')
      assert.equal(ownWebviews(appDir).length, before.webviewCount, 'app created WebView despite occupied port')
      assert.equal(requests.length, 0, `app called fake 4080 health instead of rejecting: ${JSON.stringify(requests)}`)
      const dialogShot = path.join(outDir, '04-occupied-port-chinese-dialog.png')
      const capture = captureWindow(dialog.dialog.handle, dialogShot)
      const captured = /^ok=True\b/i.test(String(capture || ''))
      if (captured) artifact('screenshot', dialogShot, 'native occupied-port dialog')
      postClose(dialog.dialog.handle)
      const exit = await waitExit(proc, 10000, 'occupied-port instance')
      await sleep(300)
      assert.deepEqual(exit, { code: 0, signal: null }, `occupied-port exit not clean: ${JSON.stringify(exit)} stderr=${proc.stderr}`)
      assert.ok(!/panicked|Failed to setup|WebView2 error/i.test(proc.stderr), `stderr indicates panic after dialog: ${proc.stderr}`)
      assert.equal(await isPortOpen(API_PORT), true, 'fake server died')
      detail = {
        appPid: proc.pid,
        dialog: dialog.dialog,
        dialogWindow: { title: dialog.title, className: dialog.className, visible: dialog.visible, rect: dialog.rect },
        dialogScreenshot: captured ? dialogShot : { captureError: capture },
        stderr: proc.stderr,
        exit,
        fakeServerRequests: requests,
        backendSpawned: ownBackends(appDir).length,
        webviewsSpawned: ownWebviews(appDir).length,
      }
      cleanupPids.delete(proc.pid)
    } finally {
      if (proc && !proc.exit) {
        spawnSync('taskkill', ['/PID', String(Number(proc.pid)), '/T', '/F'], { stdio: 'ignore', windowsHide: true })
        await sleep(300)
      }
      if (proc) cleanupPids.delete(proc.pid)
      if (fakeServer) {
        await new Promise((resolve) => fakeServer.close(resolve))
        fakeServer = null
      }
      await waitFor(async () => (await canBindPort(API_PORT)) && !(await isPortOpen(API_PORT)), '4080 free after fake server', 5000).catch(() => {})
    }
    assert.equal(ownBackends(appDir).length, 0)
    assert.equal(ownWebviews(appDir).length, 0)
    assert.equal(ownAgents(appDir).length, 0)
    return { detail }
  })

  if (otherAppDir) {
    await recordCheck('SI-06', '不同目录副本互不复用：A 运行且最小化时启动 B，B 不激活 A、不共享数据，命中占用提示并正常退出', async () => {
      activeApp = await launchApp(appDir, 'a-scope', debugPort)
      cleanupPids.add(activeApp.pid)
      await activeApp.page.locator('#bar .traffic button[data-name="min"]').click()
      const aMin = await waitFor(() => {
        const w = winQuery(activeApp.pid)
        return w.minimized ? w : null
      }, 'A minimized', 5000)
      const aBackendBefore = await waitBackendPid(appDir)
      const aWebviewBefore = ownWebviews(appDir).length
      const bProc = await spawnNoUi(otherAppDir, 'b-other')
      cleanupPids.add(bProc.pid)
      const bDialog = await waitFor(() => {
        if (bProc.exit) throw new Error(`B exited before occupied dialog (possibly reused A single-instance key): ${JSON.stringify(bProc.exit)} stderr=${bProc.stderr}`)
        const w = winQuery(bProc.pid)
        const d = (w.dialogs || [])[0]
        return d ? { ...w, dialog: d } : null
      }, 'B occupied-port dialog', 15000)
      await sleep(300)
      assert.ok(bProc.stderr.includes(`端口 ${API_PORT}`), `B stderr missing Chinese occupied message: ${bProc.stderr}`)
      assert.ok(!/panicked|Failed to setup|WebView2 error/i.test(bProc.stderr), `B stderr panic: ${bProc.stderr}`)
      const aWhile = winQuery(activeApp.pid)
      assert.equal(aWhile.minimized, true, 'B incorrectly restored/activated A window: single-instance key not directory-scoped')
      assert.equal(aWhile.handle, aMin.handle)
      assert.equal(ownBackends(otherAppDir).length, 0, 'B spawned backend while occupied')
      assert.equal(ownWebviews(otherAppDir).length, 0, 'B created webview while occupied')
      assert.equal(ownBackends(appDir).length, 1)
      assert.equal(Number(ownBackends(appDir)[0].ProcessId), aBackendBefore)
      assert.equal(ownWebviews(appDir).length, aWebviewBefore)
      postClose(bDialog.dialog.handle)
      const bExit = await waitExit(bProc, 10000, 'other copy')
      assert.deepEqual(bExit, { code: 0, signal: null })
      cleanupPids.delete(bProc.pid)
      // Restore A and close it via normal UI close button.
      winQuery(activeApp.pid, 'restore')
      await waitFor(() => winQuery(activeApp.pid).minimized === false, 'A restored for close', 5000)
      const closeA = await closeApp(activeApp)
      assert.deepEqual(closeA.exit, { code: 0, signal: null })
      cleanupPids.delete(activeApp.pid)
      activeApp = null
      assert.equal(ownAgents(appDir).length, 0)
      assert.equal(ownAgents(otherAppDir).length, 0)
      assert.equal(ownBackends(appDir).length, 0)
      assert.equal(ownBackends(otherAppDir).length, 0)
      return {
        detail: {
          aPid: aMin.pid,
          aBackendPid: aBackendBefore,
          aStayedMinimized: aWhile.minimized === true,
          bPid: bProc.pid,
          bDialog: bDialog.dialog,
          bStderr: bProc.stderr,
          bExit,
          aCloseExit: closeA.exit,
        },
      }
    })

    await recordCheck('SI-07', '不同目录副本 B 独立启动：使用自己的数据目录，不出现 A 的草稿', async () => {
      const bApp = await launchApp(otherAppDir, 'b-standalone', otherDebugPort)
      activeApp = bApp
      cleanupPids.add(bApp.pid)
      await sleep(300)
      const value = await bApp.page.locator('#message').inputValue()
      assert.equal(value, '', `B shows A draft or unexpected stale data: ${JSON.stringify(value)}`)
      assert.equal(ownBackends(otherAppDir).length, 1)
      assert.equal(ownBackends(appDir).length, 0)
      const shot = path.join(outDir, '05-other-copy-standalone.png')
      await bApp.page.screenshot({ path: shot }).catch(() => {})
      artifact('screenshot', shot, 'different directory copy started independently with empty draft')
      const backendB = await waitBackendPid(otherAppDir)
      const bWebviews = ownWebviews(otherAppDir).length
      const closeB = await closeApp(bApp)
      assert.deepEqual(closeB.exit, { code: 0, signal: null })
      cleanupPids.delete(bApp.pid)
      activeApp = null
      assert.equal(ownAgents(otherAppDir).length, 0)
      assert.equal(ownBackends(otherAppDir).length, 0)
      assert.equal(ownWebviews(otherAppDir).length, 0)
      return { detail: { bPid: bApp.pid, backendB, bWebviews, draftValueInB: value, closeExit: closeB.exit, dataIsolated: value === '' } }
    })
  }

  await recordCheck('SI-08', '最终收尾：4080 空闲、无残留本副本进程', async () => {
    assert.equal(await isPortOpen(API_PORT), false, '4080 still open')
    assert.equal(await canBindPort(API_PORT), true, '4080 not bindable')
    assert.equal(ownAgents(appDir).length, 0)
    assert.equal(ownBackends(appDir).length, 0)
    assert.equal(ownWebviews(appDir).length, 0)
    if (otherAppDir) {
      assert.equal(ownAgents(otherAppDir).length, 0)
      assert.equal(ownBackends(otherAppDir).length, 0)
      assert.equal(ownWebviews(otherAppDir).length, 0)
    }
    return { detail: { port4080Open: false, port4080Bindable: true, ownProcesses: 0 } }
  })

  report.passed = report.checks.every((c) => c.status === 'PASS')
} catch (error) {
  report.fatal = String(error?.stack || error)
  console.error('[single-instance] fatal:', error)
} finally {
  if (fakeServer) await new Promise((resolve) => fakeServer.close(() => resolve())).catch(() => {})
  await activeApp?.browser?.close().catch(() => {})
  if (activeApp && !activeApp.record.exit) {
    try {
      await closeApp(activeApp)
    } catch {
      spawnSync('taskkill', ['/PID', String(activeApp.pid), '/T', '/F'], { stdio: 'ignore', windowsHide: true })
    }
  }
  for (const pid of cleanupPids) {
    if (!pid) continue
    try {
      spawnSync('taskkill', ['/PID', String(Number(pid)), '/T', '/F'], { stdio: 'ignore', windowsHide: true })
    } catch {}
  }
  report.finishedAt = new Date().toISOString()
  writeFileSync(path.join(outDir, 'single-instance-report.json'), JSON.stringify(report, null, 2), 'utf8')
  console.log(
    'SINGLE_INSTANCE_DONE',
    JSON.stringify({
      passed: report.passed,
      checks: report.checks.map((c) => `${c.id}:${c.status}`),
      report: path.join(outDir, 'single-instance-report.json'),
    }),
  )
  process.exit(report.passed ? 0 : 1)
}
