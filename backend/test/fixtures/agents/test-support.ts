import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import Fastify, { type FastifyInstance } from 'fastify'
import type { RelayServices } from '../../../src/routes/types.js'
import { ApiError, sendError } from '../../../src/errors.js'

export const AGENT_FIXTURES_DIR = path.dirname(fileURLToPath(import.meta.url))
export const PROBE_AGENT_SCRIPT = path.join(AGENT_FIXTURES_DIR, 'probe-agent.mjs')
export const ECHO_AGENT_SCRIPT = path.join(AGENT_FIXTURES_DIR, 'echo-agent.mjs')
export const PRINT_AGENT_SCRIPT = path.join(AGENT_FIXTURES_DIR, 'print-agent.mjs')

export interface FixtureWrapperOptions {
  env?: Record<string, string>
}

/**
 * Create a real executable wrapper around a fixture .mjs script. On Windows
 * this is a .cmd wrapper (exercising cross-spawn .cmd handling); on POSIX it is
 * an executable shell script with a shebang.
 */
export function makeCommandWrapper(
  rootDir: string,
  scriptPath: string,
  name: string,
  options: FixtureWrapperOptions = {},
): string {
  fs.mkdirSync(rootDir, { recursive: true })
  const envEntries = Object.entries(options.env ?? {})
  if (process.platform === 'win32') {
    const cmdPath = path.join(rootDir, `${name}.cmd`)
    const lines = ['@echo off']
    for (const [key, value] of envEntries) lines.push(`set "${key}=${value}"`)
    lines.push(`"${process.execPath}" "${scriptPath}" %*`)
    fs.writeFileSync(cmdPath, `${lines.join('\r\n')}\r\n`, 'utf8')
    return cmdPath
  }
  const shPath = path.join(rootDir, name)
  const lines = ['#!/bin/sh']
  for (const [key, value] of envEntries) lines.push(`export ${key}='${value.replace(/'/g, "'\\''")}'`)
  lines.push(`exec "${process.execPath}" "${scriptPath}" "$@"`)
  fs.writeFileSync(shPath, `${lines.join('\n')}\n`, 'utf8')
  fs.chmodSync(shPath, 0o755)
  return shPath
}

export async function waitFor<T>(
  fn: () => T | Promise<T>,
  options: { timeoutMs?: number; intervalMs?: number; message?: string } = {},
): Promise<T> {
  const timeoutMs = options.timeoutMs ?? 6000
  const intervalMs = options.intervalMs ?? 15
  const deadline = Date.now() + timeoutMs
  let lastValue: T
  while (Date.now() < deadline) {
    lastValue = await fn()
    if (lastValue) return lastValue
    await new Promise((resolve) => setTimeout(resolve, intervalMs))
  }
  throw new Error(options.message ?? `waitFor timed out after ${timeoutMs}ms`)
}

export function withEnv(overrides: Record<string, string | undefined>): () => void {
  const previous = new Map<string, string | undefined>()
  for (const [key, value] of Object.entries(overrides)) {
    previous.set(key, process.env[key])
    if (value === undefined) delete process.env[key]
    else process.env[key] = value
  }
  return () => {
    for (const [key, value] of previous) {
      if (value === undefined) delete process.env[key]
      else process.env[key] = value
    }
  }
}

export function createMiniApp(
  register: (app: FastifyInstance, services: RelayServices, prefix: string) => void,
  services: Record<string, unknown>,
  options: { relayAuthRole?: 'operator' | 'agent' } = {},
): FastifyInstance {
  const app = Fastify({ logger: false })
  if (options.relayAuthRole) {
    app.addHook('onRequest', async (request) => {
      request.relayAuth = { role: options.relayAuthRole!, token: 'test-token' }
    })
  }
  app.setErrorHandler((error, _request, reply) => {
    if (error instanceof ApiError) return sendError(reply, error)
    const statusCode = (error as { statusCode?: number }).statusCode
    if (statusCode && statusCode >= 400 && statusCode < 500) {
      return reply
        .code(statusCode)
        .type('application/json; charset=utf-8')
        .send({
          ok: false,
          error: {
            code: 'VALIDATION_ERROR',
            message: (error as Error).message,
            messageEn: (error as Error).message,
          },
        })
    }
    return reply
      .code(500)
      .type('application/json; charset=utf-8')
      .send({
        ok: false,
        error: {
          code: 'INTERNAL_ERROR',
          message: (error as Error).message,
          messageEn: (error as Error).message,
        },
      })
  })
  register(app, services as unknown as RelayServices, '/api/v1')
  return app
}
