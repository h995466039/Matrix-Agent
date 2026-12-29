import fs from 'node:fs'
import path from 'node:path'
import { createRelayApp } from './app.js'
import {
  isStudioDaemonProcess,
  STUDIO_DAEMON_DEFAULT_PORT,
  STUDIO_DAEMON_PORT_ENV,
} from './studio/automation-daemon.js'

function resolveDaemonPort(): number {
  const raw = Number(process.env[STUDIO_DAEMON_PORT_ENV])
  return Number.isFinite(raw) && raw > 0 && raw <= 65535
    ? Math.trunc(raw)
    : STUDIO_DAEMON_DEFAULT_PORT + 1
}

async function main(): Promise<void> {
  const daemonMode = isStudioDaemonProcess()
  const instance = await createRelayApp(
    daemonMode ? { host: '127.0.0.1', port: resolveDaemonPort() } : {},
  )
  const shutdown = async (signal: string) => {
    instance.app.log.info({ signal }, 'Shutting down RELAY backend')
    try {
      await instance.close()
      process.exit(0)
    } catch (error) {
      instance.app.log.error({ err: error }, 'Error during shutdown')
      process.exit(1)
    }
  }

  process.once('SIGINT', () => {
    void shutdown('SIGINT')
  })
  process.once('SIGTERM', () => {
    void shutdown('SIGTERM')
  })

  try {
    await instance.app.listen({
      host: instance.env.host,
      port: instance.env.port,
    })
    instance.app.log.info(
      {
        host: instance.env.host,
        port: instance.env.port,
        dataDir: instance.env.dataDir,
        webDir: instance.env.webDir,
        ui: fs.existsSync(path.join(instance.env.webDir, 'index.html')) ? 'served' : 'missing',
        daemon: daemonMode,
      },
      daemonMode
        ? 'Matrix Studio automation daemon listening (headless control plane)'
        : 'RELAY control plane listening (UI + API)',
    )
    if (!fs.existsSync(path.join(instance.env.webDir, 'index.html'))) {
      instance.app.log.warn(
        'frontend/dist is missing: only the REST API is available. Run `npm run build` from the repository root.',
      )
    }
  } catch (error) {
    instance.app.log.error({ err: error }, 'Failed to start RELAY backend')
    await instance.close().catch(() => undefined)
    process.exit(1)
  }
}

void main()
