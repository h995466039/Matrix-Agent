import { loadEnvironment } from '../src/env.js'
import { probeCommand } from '../src/adapters.js'
import { resolveHarnessCommand } from '../src/command-resolver.js'
import { dshVersionArgs } from '../src/dsh-command.js'
import type { Harness } from '../src/types.js'

const HARNESSES: Harness[] = ['DSH', 'OPENCODE', 'PI']

async function main(): Promise<void> {
  const args = process.argv.slice(2)
  const serverIndex = args.indexOf('--server')
  const serverUrl = serverIndex >= 0 ? args[serverIndex + 1] : undefined

  if (serverUrl) {
    const base = serverUrl.replace(/\/+$/, '')
    const healthRes = await fetch(`${base}/api/v1/health`)
    const healthBody = await healthRes.json()
    const probeRes = await fetch(`${base}/api/v1/harnesses/probe`, { method: 'POST' })
    const probeBody = await probeRes.json()
    console.log(JSON.stringify({ mode: 'server', base, health: healthBody, probe: probeBody }, null, 2))
    if (!healthRes.ok || !probeRes.ok) process.exitCode = 1
    return
  }

  const env = loadEnvironment()
  const results = await Promise.all(
    HARNESSES.map(async (harness) => {
      const preferredDsh =
        harness === 'DSH' && resolveHarnessCommand('dsh-tui') !== 'dsh-tui' ? 'dsh-tui' : 'dsh'
      const command = env.commandOverrides[harness] ?? (harness === 'DSH' ? preferredDsh : harness.toLowerCase())
      const result = await probeCommand(
        command,
        env.probeTimeoutMs,
        harness === 'DSH' ? dshVersionArgs(command, 'runtime') : ['--version'],
      )
      return { harness, command, ...result }
    }),
  )

  console.log(
    JSON.stringify(
      {
        mode: 'local-cli-version-probe',
        platform: process.platform,
        nodeVersion: process.version,
        note: 'Only runs version flags (`dsh-tui dsh --version` for DSH); no model API calls or credits are used.',
        results,
      },
      null,
      2,
    ),
  )

  const anyOnline = results.some((item) => item.status === 'online')
  if (!anyOnline) {
    console.error(
      'No local harness responded online. Check PATH / `where pi dsh opencode` or set RELAY_PI_COMMAND / RELAY_DSH_COMMAND / RELAY_OPENCODE_COMMAND.',
    )
    process.exitCode = 1
  }
}

void main()
