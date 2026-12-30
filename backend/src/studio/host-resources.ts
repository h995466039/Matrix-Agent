import { execFile } from 'node:child_process'
import { existsSync } from 'node:fs'
import { readFile, readdir } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { promisify } from 'node:util'
import { sanitizeChildProcessEnv } from '../process.js'
import type { HostResources, MemoryUsage } from '../types/host-resources.js'

const runFile = promisify(execFile)
const MiB = 1024 * 1024

function readCpuTimes() {
  let total = 0
  let idle = 0
  for (const { times } of os.cpus()) {
    total += times.user + times.nice + times.sys + times.irq + times.idle
    idle += times.idle
  }
  return { total, idle }
}

// nvidia-smi emits a line per card. Don't count an unsupported field as zero.
export function nvidiaMemory(output: string): MemoryUsage | null {
  let used = 0
  let total = 0
  for (const line of output.trim().split(/\r?\n/)) {
    const match = /^(\d+),\s*(\d+)$/.exec(line.trim())
    if (!match || Number(match[2]) <= 0 || Number(match[1]) > Number(match[2])) return null
    used += Number(match[1])
    total += Number(match[2])
  }
  return total ? { usedBytes: used * MiB, totalBytes: total * MiB } : null
}

// The Windows WDDM counter reports dedicated bytes per adapter, with no capacity.
export function windowsMemory(output: string): MemoryUsage | null {
  const sample = output.split(/\r?\n/).find((line) => /^"\d/.test(line))
  if (!sample) return null
  const fields = sample.split('","').slice(1).map((cell) => cell.replace('"', '').replace(',', '.').trim())
  if (!fields.length || fields.some((value) => !/^\d+(?:\.\d+)?$/.test(value))) return null
  const values = fields.map(Number)
  return { usedBytes: Math.round(values.reduce((sum, value) => sum + value, 0)), totalBytes: null }
}

async function linuxMemory(): Promise<MemoryUsage | null> {
  const root = '/sys/class/drm'
  const cards = await readdir(root).catch(() => [])
  let usedBytes = 0
  let totalBytes = 0
  for (const card of cards.filter((entry) => /^card\d+$/.test(entry))) {
    const file = path.join(root, card, 'device', 'mem_info_vram_')
    const [used, total] = await Promise.all(['used', 'total'].map((key) =>
      readFile(file + key, 'utf8').then(Number).catch(() => NaN),
    ))
    if (used == null || total == null || !(total > 0 && used >= 0 && used <= total)) continue
    usedBytes += used
    totalBytes += total
  }
  return totalBytes ? { usedBytes, totalBytes } : null
}

// Use system locations only, independent of the open workspace and its PATH.
async function readVideoMemory(): Promise<MemoryUsage | null> {
  const windows = process.platform === 'win32'
  if (!windows && process.platform !== 'linux') return null
  const system = path.join(process.env.SystemRoot || 'C:\\Windows', 'System32')
  const candidates = windows
    ? [
        path.join(system, 'nvidia-smi.exe'),
        path.join(process.env.ProgramFiles || 'C:\\Program Files', 'NVIDIA Corporation', 'NVSMI', 'nvidia-smi.exe'),
      ]
    : ['/usr/bin/nvidia-smi', '/usr/lib/wsl/lib/nvidia-smi']
  const nvidia = candidates.find((file) => existsSync(file))
  const options = { windowsHide: true, timeout: 1800, maxBuffer: 32768, env: sanitizeChildProcessEnv() }
  if (nvidia) {
    const args = ['--query-gpu=memory.used,memory.total', '--format=csv,noheader,nounits']
    const result = await runFile(nvidia, args, options).catch(() => null)
    const memory = result && nvidiaMemory(result.stdout)
    if (memory) return memory
  }
  if (!windows) return linuxMemory()
  const args = ['\\GPU Adapter Memory(*)\\Dedicated Usage', '-sc', '1']
  const result = await runFile(path.join(system, 'typeperf.exe'), args, options).catch(() => null)
  return result && windowsMemory(result.stdout)
}

// Sample only on demand. Concurrent windows share both an in-flight probe and
// the latest reading. A long pause starts a new CPU window on resume.
export class HostResourceMonitor {
  private previous: ReturnType<typeof readCpuTimes> | null = null
  private sampledAt = 0
  private sample?: Promise<HostResources>

  snapshot() {
    const elapsed = performance.now() - this.sampledAt
    if (elapsed > 10_000) this.previous = null
    if (!this.sample || elapsed > 1500) {
      this.sampledAt = Infinity
      this.sample = this.collect().finally(() => { this.sampledAt = performance.now() })
    }
    return this.sample
  }

  private async collect(): Promise<HostResources> {
    const gpu = readVideoMemory().catch(() => null)
    const start = this.previous ?? readCpuTimes()
    if (!this.previous) await delay(200)
    const end = readCpuTimes()
    this.previous = end
    const elapsed = end.total - start.total
    const idle = end.idle - start.idle
    const cpuPercent = elapsed > 0 && idle >= 0 && idle <= elapsed ? Math.round(100 * (1 - idle / elapsed)) : null
    const totalBytes = os.totalmem()
    return {
      cpuPercent,
      memory: { usedBytes: totalBytes - os.freemem(), totalBytes },
      vram: await gpu,
      unifiedMemory: process.platform === 'darwin' && process.arch === 'arm64',
    }
  }
}
