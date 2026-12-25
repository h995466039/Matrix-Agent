import { CliError } from './errors.mjs'
import { redactUrlForDisplay } from './redact.mjs'

export class MatrixClient {
  constructor({ baseUrl, token = '', timeoutMs = 60_000, signal, fetchImpl = globalThis.fetch }) {
    if (typeof fetchImpl !== 'function') {
      throw new CliError('当前 Node 运行时不支持 fetch，请使用 Node 24+。', {
        exitCode: 3,
        code: 'FETCH_UNAVAILABLE',
      })
    }
    this.baseUrl = baseUrl
    this.token = token
    this.timeoutMs = timeoutMs
    this.signal = signal
    this.fetchImpl = fetchImpl
    this.apiRoot = /\/api\/v1\/?$/.test(baseUrl)
      ? baseUrl.replace(/\/+$/, '')
      : `${baseUrl.replace(/\/+$/, '')}/api/v1`
  }

  buildUrl(path, query) {
    const url = new URL(`${this.apiRoot}${path}`)
    if (query && typeof query === 'object') {
      for (const [key, value] of Object.entries(query)) {
        if (value === undefined || value === null || value === '') continue
        url.searchParams.set(key, String(value))
      }
    }
    return url.toString()
  }

  async request(method, path, options = {}) {
    const url = this.buildUrl(path, options.query)
    const timeoutMs = options.timeoutMs ?? this.timeoutMs
    const controller = new AbortController()
    let timedOut = false
    const timer = setTimeout(() => {
      timedOut = true
      controller.abort()
    }, Math.max(1, timeoutMs))
    timer.unref?.()
    const onAbort = () => controller.abort()
    if (this.signal) {
      if (this.signal.aborted) controller.abort()
      else this.signal.addEventListener('abort', onAbort, { once: true })
    }

    try {
      const headers = { Accept: 'application/json' }
      if (options.body !== undefined) headers['Content-Type'] = 'application/json'
      if (this.token) headers.Authorization = `Bearer ${this.token}`
      if (options.idempotencyKey) headers['Idempotency-Key'] = options.idempotencyKey

      let response
      try {
        response = await this.fetchImpl(url, {
          method,
          headers,
          body: options.body !== undefined ? JSON.stringify(options.body) : undefined,
          signal: controller.signal,
        })
      } catch (error) {
        if (this.signal?.aborted) {
          throw new CliError('已取消', { exitCode: 130, code: 'CANCELLED' })
        }
        if (timedOut) {
          throw new CliError(`请求超时（${Math.round(timeoutMs)}ms）：${method} ${path}`, {
            exitCode: 3,
            code: 'REQUEST_TIMEOUT',
          })
        }
        const cause =
          error?.cause?.code ?? error?.code ?? error?.cause?.name ?? error?.name ?? 'UNKNOWN'
        throw new CliError(
          `无法连接控制面 ${redactUrlForDisplay(this.baseUrl)}（${cause}）`,
          { exitCode: 3, code: 'CONNECTION_FAILED' },
        )
      }

      const text = await response.text()
      let payload = null
      if (text) {
        try {
          payload = JSON.parse(text)
        } catch {
          payload = null
        }
      }

      if (!response.ok || (payload && typeof payload === 'object' && payload.ok === false)) {
        const apiError =
          payload && typeof payload === 'object' && payload.error && typeof payload.error === 'object'
            ? payload.error
            : null
        const message =
          (apiError && typeof apiError.message === 'string' && apiError.message) ||
          (text && text.trim().slice(0, 300)) ||
          `HTTP ${response.status} ${response.statusText}`.trim()
        throw new CliError(message, {
          exitCode: 1,
          code:
            (apiError && typeof apiError.code === 'string' && apiError.code) ||
            `HTTP_${response.status}`,
          status: response.status,
          details: apiError && 'details' in apiError ? apiError.details : undefined,
        })
      }

      if (payload === null) {
        throw new CliError(`控制面返回了非 JSON 响应（HTTP ${response.status}）`, {
          exitCode: 1,
          code: 'INVALID_RESPONSE',
          status: response.status,
        })
      }
      if (payload && typeof payload === 'object' && payload.ok === true && 'data' in payload) {
        return payload.data
      }
      return payload
    } finally {
      clearTimeout(timer)
      this.signal?.removeEventListener('abort', onAbort)
    }
  }

  get(path, options = {}) {
    return this.request('GET', path, options)
  }

  post(path, body, options = {}) {
    return this.request('POST', path, { ...options, body })
  }

  patch(path, body, options = {}) {
    return this.request('PATCH', path, { ...options, body })
  }

  delete(path, body, options = {}) {
    return this.request('DELETE', path, { ...options, body })
  }

  async getBinary(path, options = {}) {
    const url = this.buildUrl(path, options.query)
    const timeoutMs = options.timeoutMs ?? this.timeoutMs
    const controller = new AbortController()
    let timedOut = false
    const timer = setTimeout(() => {
      timedOut = true
      controller.abort()
    }, Math.max(1, timeoutMs))
    timer.unref?.()
    const onAbort = () => controller.abort()
    if (this.signal) {
      if (this.signal.aborted) controller.abort()
      else this.signal.addEventListener('abort', onAbort, { once: true })
    }

    try {
      const headers = { Accept: options.accept ?? '*/*' }
      if (this.token) headers.Authorization = `Bearer ${this.token}`
      let response
      try {
        response = await this.fetchImpl(url, {
          method: 'GET',
          headers,
          signal: controller.signal,
        })
      } catch (error) {
        if (this.signal?.aborted) {
          throw new CliError('已取消', { exitCode: 130, code: 'CANCELLED' })
        }
        if (timedOut) {
          throw new CliError(`请求超时（${Math.round(timeoutMs)}ms）：GET ${path}`, {
            exitCode: 3,
            code: 'REQUEST_TIMEOUT',
          })
        }
        const cause =
          error?.cause?.code ?? error?.code ?? error?.cause?.name ?? error?.name ?? 'UNKNOWN'
        throw new CliError(
          `无法连接控制面 ${redactUrlForDisplay(this.baseUrl)}（${cause}）`,
          { exitCode: 3, code: 'CONNECTION_FAILED' },
        )
      }

      if (!response.ok) {
        const text = await response.text()
        let payload = null
        if (text) {
          try {
            payload = JSON.parse(text)
          } catch {
            payload = null
          }
        }
        const apiError =
          payload && typeof payload === 'object' && payload.error && typeof payload.error === 'object'
            ? payload.error
            : null
        const message =
          (apiError && typeof apiError.message === 'string' && apiError.message) ||
          (text && text.trim().slice(0, 300)) ||
          `HTTP ${response.status} ${response.statusText}`.trim()
        throw new CliError(message, {
          exitCode: 1,
          code:
            (apiError && typeof apiError.code === 'string' && apiError.code) ||
            `HTTP_${response.status}`,
          status: response.status,
          details: apiError && 'details' in apiError ? apiError.details : undefined,
        })
      }

      const buffer = Buffer.from(await response.arrayBuffer())
      return {
        buffer,
        bytes: buffer.length,
        contentType: response.headers?.get?.('content-type') ?? '',
        status: response.status,
      }
    } finally {
      clearTimeout(timer)
      this.signal?.removeEventListener('abort', onAbort)
    }
  }
}
