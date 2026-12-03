import { createRelayApp } from './app.js'

async function main(): Promise<void> {
  const instance = await createRelayApp()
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
      { host: instance.env.host, port: instance.env.port, dataDir: instance.env.dataDir },
      'RELAY control-plane backend listening',
    )
  } catch (error) {
    instance.app.log.error({ err: error }, 'Failed to start RELAY backend')
    await instance.close().catch(() => undefined)
    process.exit(1)
  }
}

void main()
