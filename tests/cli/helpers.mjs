import http from 'node:http'
import path from 'node:path'
import { spawn } from 'node:child_process'
import { fileURLToPath } from 'node:url'

const repoRoot = path.resolve(fileURLToPath(new URL('../..', import.meta.url)))
const binPath = path.join(repoRoot, 'bin', 'matrix.mjs')

export function runCli(args, options = {}) {
  const cleanEnv = { ...process.env }
  delete cleanEnv.MATRIX_API_TOKEN
  delete cleanEnv.RELAY_AUTH_TOKEN
  delete cleanEnv.MATRIX_API_BASE
  cleanEnv.MATRIX_CLI_POLL_MS = '20'
  Object.assign(cleanEnv, options.env ?? {})

  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [binPath, ...args], {
      cwd: repoRoot,
      env: cleanEnv,
      stdio: ['pipe', 'pipe', 'pipe'],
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
      reject(new Error(`CLI 超时未退出: ${args.join(' ')}`))
    }, 15_000)
    child.on('error', (error) => {
      clearTimeout(timer)
      reject(error)
    })
    child.on('close', (code, signal) => {
      clearTimeout(timer)
      resolve({ code, signal, stdout, stderr })
    })
    if (options.input !== undefined) child.stdin.end(options.input)
    else child.stdin.end()
  })
}

export async function startMockServer(handler) {
  const requests = []
  const server = http.createServer(async (request, response) => {
    const chunks = []
    for await (const chunk of request) chunks.push(chunk)
    const rawBody = Buffer.concat(chunks).toString('utf8')
    let body = null
    if (rawBody) {
      try {
        body = JSON.parse(rawBody)
      } catch {
        body = rawBody
      }
    }
    const url = new URL(request.url ?? '/', 'http://127.0.0.1')
    const record = {
      method: request.method ?? 'GET',
      path: url.pathname,
      query: Object.fromEntries(url.searchParams.entries()),
      headers: request.headers,
      body,
      rawBody,
    }
    requests.push(record)
    try {
      const result = (await handler(record, requests)) ?? {}
      const status = result.status ?? 200
      response.statusCode = status
      if (Object.prototype.hasOwnProperty.call(result, 'raw')) {
        response.setHeader('content-type', result.contentType ?? 'text/plain; charset=utf-8')
        response.end(String(result.raw))
        return
      }
      response.setHeader('content-type', 'application/json; charset=utf-8')
      if (result.error) {
        response.end(
          JSON.stringify({
            ok: false,
            error: result.error,
            serverTime: new Date().toISOString(),
          }),
        )
        return
      }
      response.end(
        JSON.stringify({
          ok: true,
          data: result.data ?? null,
          serverTime: new Date().toISOString(),
        }),
      )
    } catch (error) {
      response.statusCode = 500
      response.setHeader('content-type', 'application/json; charset=utf-8')
      response.end(
        JSON.stringify({
          ok: false,
          error: { code: 'MOCK_ERROR', message: error instanceof Error ? error.message : String(error) },
        }),
      )
    }
  })
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
  const address = server.address()
  if (!address || typeof address === 'string') throw new Error('无法获取 mock 端口')
  return {
    url: `http://127.0.0.1:${address.port}`,
    requests,
    close: () =>
      new Promise((resolve) => {
        server.closeAllConnections?.()
        server.close(() => resolve())
      }),
  }
}

export function parseJson(text) {
  return JSON.parse(text)
}

export const MODEL_TARGET = {
  kind: 'model',
  id: 'mdl-chat',
  version: 1,
  name: '通用对话',
  routes: ['reply'],
  defaultModelId: 'mdl-chat',
  models: [
    {
      id: 'mdl-chat',
      version: 1,
      name: '通用对话',
      routes: ['reply'],
      reasoningOptions: ['low', 'medium', 'high'],
    },
  ],
}

export const ENGINE_TARGET = {
  kind: 'engine',
  id: 'eng-pi',
  version: 1,
  name: 'Pi',
  harness: 'PI',
  routes: ['reply', 'task'],
  defaultModelId: 'mdl-chat',
  models: [
    {
      id: 'mdl-chat',
      version: 1,
      name: '通用对话',
      routes: ['reply', 'task'],
    },
  ],
}
