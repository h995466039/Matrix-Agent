import type { RelayDatabase } from '../db.js'
import { ApiError, notFound } from '../errors.js'
import { BUILTIN_MAGPIE_OPENCODE_GO } from './opencode-go.js'

const ENV_CREDENTIAL_RE = /^env:MATRIX_STUDIO_KEY_([A-Z0-9_]+)$/
const REMOTE_CODE_RE = /^[A-Za-z0-9][A-Za-z0-9_.:/-]{0,99}$/
const MAX_CONTEXT_WINDOW = 2048 * 1024
const MAX_PROVIDER_MODELS = 1000
const DEFAULT_REQUEST_TIMEOUT_MS = 5_000
const MIN_REQUEST_TIMEOUT_MS = 50
const MAX_REQUEST_TIMEOUT_MS = 60_000
const MAX_RESPONSE_BYTES = 1024 * 1024

export type ProviderEndpointProblem =
  | 'invalid'
  | 'scheme'
  | 'credentials'
  | 'query'
  | 'whitespace'
  | 'hostname'
  | 'external_http'

export type ProviderEndpointCheck =
  | { ok: true; endpoint: string; loopback: boolean }
  | { ok: false; problem: ProviderEndpointProblem }

export interface ProviderCredentialInspection {
  state: 'ready' | 'missing' | 'unneeded'
  reason: string | null
  endpoint?: string
  loopback?: boolean
  apiKey?: string
  keyEnvName?: string
  urlEnvName?: string
}

export interface ProviderModelCapabilities {
  vision: boolean
  reasoning: boolean
  contextWindow: number
}

export interface ProviderModelInfo {
  code: string
  name: string
  capabilities: ProviderModelCapabilities
}

export type SupportedOpenAIProtocol = 'openai-compatible' | 'openai-responses'

export interface ResolvedStudioModel {
  endpoint: string
  apiKey?: string
  remoteModel: string
  protocol: string
}

export function isSupportedOpenAIProtocol(protocol: unknown): protocol is SupportedOpenAIProtocol {
  return protocol === 'openai-compatible' || protocol === 'openai-responses'
}

export type ProviderRequestErrorCode =
  | 'REDIRECT'
  | 'HTTP_ERROR'
  | 'TIMEOUT'
  | 'NETWORK'
  | 'RESPONSE_TOO_LARGE'
  | 'INVALID_RESPONSE'

export class ProviderRequestError extends Error {
  readonly code: ProviderRequestErrorCode

  constructor(code: ProviderRequestErrorCode, message: string) {
    super(message)
    this.name = 'ProviderRequestError'
    this.code = code
  }
}

export function isValidStudioCredentialRef(value: string): boolean {
  return ENV_CREDENTIAL_RE.test(value)
}

function isLoopbackHostname(hostname: string): boolean {
  const host = hostname.toLowerCase().replace(/^\[|\]$/g, '')
  if (host === 'localhost' || host === '::1') return true
  if (!/^127(?:\.\d{1,3}){3}$/.test(host)) return false
  return host.split('.').every((part) => {
    const numeric = Number(part)
    return Number.isInteger(numeric) && numeric >= 0 && numeric <= 255
  })
}

/**
 * Validate a provider base URL. Credentials, query strings, fragments and
 * whitespace are always rejected. Only loopback addresses may use plain HTTP;
 * every external address must use HTTPS.
 */
export function validateProviderEndpoint(raw: string): ProviderEndpointCheck {
  if (/[\s\u0000-\u001f\u007f]/.test(raw)) return { ok: false, problem: 'whitespace' }
  if (raw.includes('?') || raw.includes('#')) return { ok: false, problem: 'query' }
  let url: URL
  try {
    url = new URL(raw)
  } catch {
    return { ok: false, problem: 'invalid' }
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') {
    return { ok: false, problem: 'scheme' }
  }
  if (url.username || url.password) return { ok: false, problem: 'credentials' }
  if (url.search || url.hash) return { ok: false, problem: 'query' }
  if (!url.hostname) return { ok: false, problem: 'hostname' }
  const loopback = isLoopbackHostname(url.hostname)
  if (!loopback && url.protocol !== 'https:') return { ok: false, problem: 'external_http' }
  const pathname = url.pathname.replace(/\/+$/, '')
  return { ok: true, endpoint: `${url.protocol}//${url.host}${pathname}`, loopback }
}

function inspectCredentialEnvironment(
  protocol: string,
  endpointInput: string,
  credentialRef: string | null | undefined,
): ProviderCredentialInspection {
  const endpointCheck = validateProviderEndpoint(endpointInput)
  const ref = typeof credentialRef === 'string' ? credentialRef.trim() : ''

  if (!ref) {
    if (!endpointCheck.ok) {
      if (endpointCheck.problem === 'external_http') {
        return { state: 'missing', reason: '供应商地址不合法：外部地址必须使用 HTTPS。' }
      }
      return { state: 'missing', reason: '供应商地址不合法，无法使用。' }
    }
    if (protocol === 'ollama' && endpointCheck.loopback) {
      return {
        state: 'unneeded',
        reason: null,
        endpoint: endpointCheck.endpoint,
        loopback: true,
      }
    }
    if (isSupportedOpenAIProtocol(protocol) && endpointCheck.loopback) {
      return {
        state: 'unneeded',
        reason: null,
        endpoint: endpointCheck.endpoint,
        loopback: true,
        ...(endpointCheck.endpoint === BUILTIN_MAGPIE_OPENCODE_GO.endpoint
          ? { apiKey: BUILTIN_MAGPIE_OPENCODE_GO.apiKey }
          : {}),
      }
    }
    return {
      state: 'missing',
      reason:
        '外部供应商需要配置 env:MATRIX_STUDIO_KEY_<NAME> 凭据引用，并由服务端设置匹配的 MATRIX_STUDIO_URL_<NAME>。',
      ...(endpointCheck.ok
        ? { endpoint: endpointCheck.endpoint, loopback: endpointCheck.loopback }
        : {}),
    }
  }

  const match = ENV_CREDENTIAL_RE.exec(ref)
  if (!match) {
    return {
      state: 'missing',
      reason:
        '旧凭据引用不可用；请迁移为 env:MATRIX_STUDIO_KEY_<NAME>，并由服务端设置匹配的 MATRIX_STUDIO_URL_<NAME>。',
      ...(endpointCheck.ok
        ? { endpoint: endpointCheck.endpoint, loopback: endpointCheck.loopback }
        : {}),
    }
  }
  const name = match[1] as string
  const keyEnvName = `MATRIX_STUDIO_KEY_${name}`
  const urlEnvName = `MATRIX_STUDIO_URL_${name}`
  if (!endpointCheck.ok) {
    return {
      state: 'missing',
      reason:
        endpointCheck.problem === 'external_http'
          ? '供应商地址不合法：外部地址必须使用 HTTPS。'
          : '供应商地址不合法，凭据不可用。',
      keyEnvName,
      urlEnvName,
    }
  }

  const configuredUrlRaw = process.env[urlEnvName]
  if (typeof configuredUrlRaw !== 'string' || !configuredUrlRaw.trim()) {
    return {
      state: 'missing',
      reason: `缺少环境变量 ${urlEnvName}，无法校验供应商地址。`,
      endpoint: endpointCheck.endpoint,
      loopback: endpointCheck.loopback,
      keyEnvName,
      urlEnvName,
    }
  }
  const configuredUrl = validateProviderEndpoint(configuredUrlRaw.trim())
  if (!configuredUrl.ok || configuredUrl.endpoint !== endpointCheck.endpoint) {
    return {
      state: 'missing',
      reason: `环境变量 ${urlEnvName} 与供应商地址不一致或格式无效，凭据不可用。`,
      endpoint: endpointCheck.endpoint,
      loopback: endpointCheck.loopback,
      keyEnvName,
      urlEnvName,
    }
  }

  const keyRaw = process.env[keyEnvName]
  if (typeof keyRaw !== 'string' || !keyRaw.trim()) {
    return {
      state: 'missing',
      reason: `缺少环境变量 ${keyEnvName} 或值为空。`,
      endpoint: endpointCheck.endpoint,
      loopback: endpointCheck.loopback,
      keyEnvName,
      urlEnvName,
    }
  }
  const apiKey = keyRaw.trim()
  if (apiKey.length > 4096 || /[\u0000-\u001f\u007f]/.test(apiKey)) {
    return {
      state: 'missing',
      reason: `环境变量 ${keyEnvName} 的值不合法。`,
      endpoint: endpointCheck.endpoint,
      loopback: endpointCheck.loopback,
      keyEnvName,
      urlEnvName,
    }
  }
  return {
    state: 'ready',
    reason: null,
    endpoint: endpointCheck.endpoint,
    loopback: endpointCheck.loopback,
    apiKey,
    keyEnvName,
    urlEnvName,
  }
}

/**
 * Inspect a provider's credential state without performing any network I/O.
 * Only the exact MATRIX_STUDIO_KEY_<NAME> and MATRIX_STUDIO_URL_<NAME>
 * variables derived from a validated env: reference are ever read.
 */
export function inspectProviderCredential(
  protocol: string,
  endpoint: string,
  credentialRef: string | null | undefined,
): ProviderCredentialInspection {
  return inspectCredentialEnvironment(protocol, endpoint, credentialRef)
}

export function resolveProviderAccess(input: {
  protocol: string
  endpoint: string
  credentialRef?: string | null
}): { endpoint: string; apiKey?: string } {
  if (!isSupportedOpenAIProtocol(input.protocol)) {
    throw new ApiError(
      422,
      'CAPABILITY_UNSUPPORTED',
      `暂不支持协议 ${input.protocol}；当前仅支持 OpenAI Chat Completions 兼容接口与 OpenAI Responses 接口。`,
      `Provider protocol ${input.protocol} is not supported; only OpenAI Chat Completions compatible (openai-compatible) and OpenAI Responses (openai-responses) are supported.`,
      { protocol: input.protocol, supported: ['openai-compatible', 'openai-responses'] },
    )
  }
  const inspection = inspectCredentialEnvironment(
    input.protocol,
    input.endpoint,
    input.credentialRef,
  )
  if (inspection.state === 'missing' || !inspection.endpoint) {
    const reason = inspection.reason ?? '供应商凭据不可用。'
    throw new ApiError(422, 'INVALID_STATE_TRANSITION', reason, reason, {
      credentialState: inspection.state,
    })
  }
  return {
    endpoint: inspection.endpoint,
    ...(inspection.apiKey ? { apiKey: inspection.apiKey } : {}),
  }
}

interface RuntimeModelRow {
  id: string
  version: number
  provider: string
  remote_model: string
  endpoint_ref: string
  credential_ref: string | null
  enabled: number
}

interface RuntimeProviderRow {
  id: string
  name: string
  protocol: string
  endpoint: string
  credential_ref: string | null
  enabled: number
}

/**
 * Synchronously resolve a non-fixture Studio model into the connection details
 * needed by the generation worker. Fixture models stay on the explicit fixture
 * adapter path and are rejected here.
 */
export function resolveStudioModel(db: RelayDatabase, modelId: string): ResolvedStudioModel {
  const model = db
    .prepare(
      `SELECT id, version, provider, remote_model, endpoint_ref, credential_ref, enabled
       FROM studio_models WHERE id = ? ORDER BY version DESC LIMIT 1`,
    )
    .get(modelId) as RuntimeModelRow | undefined
  if (!model) throw notFound('Model', modelId)
  if (model.provider === 'fixture' || model.endpoint_ref.startsWith('fixture://')) {
    throw new ApiError(
      422,
      'CAPABILITY_UNSUPPORTED',
      `fixture 模型 ${model.id} 仅用于显式演示，不能通过供应商运行时解析。`,
      `Fixture model ${model.id} is for explicit demo use only and cannot be resolved by the provider runtime.`,
      { modelId: model.id },
    )
  }
  if (!model.enabled) {
    throw new ApiError(
      422,
      'INVALID_STATE_TRANSITION',
      `模型 ${model.id} 已停用，无法解析供应商连接。`,
      `Model ${model.id} is disabled and cannot be resolved to a provider connection.`,
      { modelId: model.id },
    )
  }
  if (!REMOTE_CODE_RE.test(model.remote_model)) {
    throw new ApiError(
      422,
      'INVALID_STATE_TRANSITION',
      `模型 ${model.id} 的远端模型代码不合法。`,
      `Model ${model.id} has an invalid remote model code.`,
      { modelId: model.id },
    )
  }
  const provider = db
    .prepare(
      `SELECT id, name, protocol, endpoint, credential_ref, enabled
       FROM studio_providers WHERE id = ?`,
    )
    .get(model.provider) as RuntimeProviderRow | undefined
  if (!provider) {
    throw new ApiError(
      422,
      'INVALID_STATE_TRANSITION',
      `模型 ${model.id} 关联的供应商 ${model.provider} 不存在。`,
      `Model ${model.id} references missing provider ${model.provider}.`,
      { modelId: model.id, providerId: model.provider },
    )
  }
  if (!provider.enabled) {
    throw new ApiError(
      422,
      'INVALID_STATE_TRANSITION',
      `供应商 ${provider.name} 已停用，无法解析模型 ${model.id}。`,
      `Provider ${provider.name} is disabled and cannot resolve model ${model.id}.`,
      { modelId: model.id, providerId: provider.id },
    )
  }
  const access = resolveProviderAccess({
    protocol: provider.protocol,
    endpoint: provider.endpoint,
    credentialRef: provider.credential_ref,
  })
  return {
    endpoint: access.endpoint,
    ...(access.apiKey ? { apiKey: access.apiKey } : {}),
    remoteModel: model.remote_model,
    protocol: provider.protocol,
  }
}

function requestTimeoutMs(): number {
  const raw = process.env.MATRIX_STUDIO_HTTP_TIMEOUT_MS
  if (typeof raw === 'string' && /^\d+$/.test(raw.trim())) {
    const parsed = Number(raw.trim())
    if (Number.isFinite(parsed)) {
      return Math.min(MAX_REQUEST_TIMEOUT_MS, Math.max(MIN_REQUEST_TIMEOUT_MS, parsed))
    }
  }
  return DEFAULT_REQUEST_TIMEOUT_MS
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function networkErrorCode(error: unknown): string | null {
  if (!isRecord(error)) return null
  const cause = isRecord(error.cause) ? error.cause : error
  const code = cause.code
  return typeof code === 'string' && /^[A-Z0-9_]{2,40}$/.test(code) ? code : null
}

export async function readLimitedText(response: Response, maxBytes: number): Promise<string> {
  const header = response.headers.get('content-length')
  if (header && /^\d+$/.test(header.trim()) && Number(header.trim()) > maxBytes) {
    await response.body?.cancel().catch(() => {})
    throw new ProviderRequestError('RESPONSE_TOO_LARGE', '供应商响应体超过大小限制。')
  }
  if (!response.body) return ''
  const reader = response.body.getReader()
  const chunks: Buffer[] = []
  let total = 0
  try {
    for (;;) {
      const { done, value } = await reader.read()
      if (done) break
      if (!value) continue
      total += value.byteLength
      if (total > maxBytes) {
        await reader.cancel().catch(() => {})
        throw new ProviderRequestError('RESPONSE_TOO_LARGE', '供应商响应体超过大小限制。')
      }
      chunks.push(Buffer.from(value))
    }
  } finally {
    reader.releaseLock()
  }
  return Buffer.concat(chunks).toString('utf8')
}

function readPositiveInt(record: Record<string, unknown>, keys: string[]): number | null {
  for (const key of keys) {
    const value = record[key]
    const numeric =
      typeof value === 'number'
        ? value
        : typeof value === 'string' && /^\d+$/.test(value.trim())
          ? Number(value.trim())
          : Number.NaN
    if (Number.isInteger(numeric) && numeric > 0) {
      return Math.min(numeric, MAX_CONTEXT_WINDOW)
    }
  }
  return null
}

function readBoolean(record: Record<string, unknown>, keys: string[]): boolean | null {
  for (const key of keys) {
    const value = record[key]
    if (typeof value === 'boolean') return value
  }
  return null
}

function readImageCapability(value: unknown): boolean | null {
  if (typeof value === 'boolean') return value
  if (!isRecord(value)) return null
  return readBoolean(value, ['supported', 'enabled', 'vision'])
}

function detectVisionMetadata(record: Record<string, unknown>): boolean | null {
  const direct = readBoolean(record, [
    'vision',
    'supports_vision',
    'supportsVision',
    'supports_images',
    'supportsImages',
  ])
  if (direct !== null) return direct
  const nested = isRecord(record.capabilities) ? record.capabilities : {}
  const nestedDirect = readBoolean(nested, [
    'vision',
    'supports_vision',
    'supportsVision',
    'supports_images',
    'supportsImages',
  ])
  if (nestedDirect !== null) return nestedDirect
  if (isRecord(nested.input)) {
    const nestedImage = readImageCapability(nested.input.image)
    if (nestedImage !== null) return nestedImage
  }
  if (isRecord(record.input)) {
    const inputImage = readImageCapability(record.input.image)
    if (inputImage !== null) return inputImage
  }
  const modalityLists: unknown[][] = []
  const collectModalities = (value: unknown): void => {
    if (Array.isArray(value)) {
      modalityLists.push(value)
      return
    }
    if (!isRecord(value)) return
    if (Array.isArray(value.input)) modalityLists.push(value.input)
    else if (Array.isArray(value.input_modalities)) modalityLists.push(value.input_modalities)
  }
  collectModalities(record.input_modalities)
  if (isRecord(record.architecture)) collectModalities(record.architecture.input_modalities)
  collectModalities(record.modalities)
  collectModalities(nested.input_modalities)
  collectModalities(nested.modalities)
  if (modalityLists.length === 0) return null
  return modalityLists.some((list) =>
    list.some((item) => typeof item === 'string' && /image|vision/i.test(item)),
  )
}

/**
 * Conservative fallback for sparse `/models` metadata: only clearly
 * multimodal model families are treated as vision-capable. Explicit metadata
 * (including explicit false) always wins over this heuristic.
 */
function matchesVisionFamilyHeuristic(code: string, name: string): boolean {
  for (const raw of [code, name]) {
    if (typeof raw !== 'string' || !raw) continue
    const value = raw.toLowerCase()
    if (/(?:^|[^a-z0-9])gemini(?:$|[-_.\s])/.test(value)) return true
    if (
      /(?:^|[^a-z0-9])gpt[-_.\s]+(?:4o(?=$|[^a-z0-9])|4[.-]1(?=$|[^0-9])|4[.-]5(?=$|[^0-9])|5(?=$|[^0-9])|6(?=$|[^0-9]))/.test(
        value,
      )
    ) {
      return true
    }
    if (
      /(?:^|[^a-z0-9])claude(?:[-_.\s]+(?:haiku|sonnet|opus|instant))*[-_.\s]+[345](?=$|[^0-9])/.test(
        value,
      )
    ) {
      return true
    }
    if (/(?:^|[^a-z0-9])grok[-_.\s]+[4-9](?=$|[^0-9])/.test(value)) return true
  }
  return false
}

function capabilitiesFrom(
  record: Record<string, unknown>,
  identity: { code: string; name: string },
): ProviderModelCapabilities {
  const nested = isRecord(record.capabilities) ? record.capabilities : {}
  const contextWindow =
    readPositiveInt(record, [
      'context_window',
      'contextWindow',
      'context_length',
      'contextLength',
      'max_context_length',
      'maxContextLength',
      'max_input_tokens',
      'maxInputTokens',
    ]) ??
    readPositiveInt(nested, ['context_window', 'contextWindow', 'context_length', 'max_input_tokens']) ??
    0
  const vision =
    detectVisionMetadata(record) ?? matchesVisionFamilyHeuristic(identity.code, identity.name)
  const reasoning =
    readBoolean(record, ['reasoning', 'supports_reasoning', 'supportsReasoning']) ??
    readBoolean(nested, ['reasoning', 'supports_reasoning']) ??
    false
  return { vision, reasoning, contextWindow }
}

function normalizeModelEntries(parsed: unknown): ProviderModelInfo[] {
  const list: unknown[] | null = Array.isArray(parsed)
    ? parsed
    : isRecord(parsed) && Array.isArray(parsed.data)
      ? parsed.data
      : isRecord(parsed) && Array.isArray(parsed.models)
        ? parsed.models
        : null
  if (!list) {
    throw new ProviderRequestError('INVALID_RESPONSE', '供应商响应缺少模型列表。')
  }
  const models: ProviderModelInfo[] = []
  const seen = new Set<string>()
  for (const entry of list) {
    let rawId: unknown
    let rawName: unknown
    let record: Record<string, unknown> = {}
    if (typeof entry === 'string') {
      rawId = entry
    } else if (isRecord(entry)) {
      record = entry
      rawId = entry.id ?? entry.model ?? entry.name
      rawName = entry.name ?? entry.display_name
    } else {
      continue
    }
    if (typeof rawId !== 'string') continue
    const code = rawId.trim()
    if (!code || !REMOTE_CODE_RE.test(code)) continue
    if (seen.has(code)) continue
    seen.add(code)
    const name =
      typeof rawName === 'string' && rawName.trim() ? rawName.trim().slice(0, 120) : code
    models.push({ code, name, capabilities: capabilitiesFrom(record, { code, name }) })
    if (models.length >= MAX_PROVIDER_MODELS) break
  }
  return models
}

/**
 * Fetch the OpenAI-compatible GET /models endpoint with redirects disabled,
 * a strict timeout, a bounded response body and no query string or embedded
 * credentials. Errors are sanitized and never include response bodies or
 * authorization headers.
 */
export async function fetchProviderModels(
  endpoint: string,
  apiKey?: string,
): Promise<ProviderModelInfo[]> {
  const check = validateProviderEndpoint(endpoint)
  if (!check.ok) {
    throw new ApiError(
      422,
      'INVALID_STATE_TRANSITION',
      '供应商地址不合法，无法请求模型列表。',
      'The provider endpoint is invalid and cannot be queried.',
    )
  }
  const timeoutMs = requestTimeoutMs()
  const controller = new AbortController()
  let timedOut = false
  const timer = setTimeout(() => {
    timedOut = true
    controller.abort()
  }, timeoutMs)
  timer.unref?.()
  try {
    const headers: Record<string, string> = { Accept: 'application/json' }
    if (apiKey) headers.Authorization = `Bearer ${apiKey}`
    const response = await fetch(`${check.endpoint}/models`, {
      method: 'GET',
      headers,
      redirect: 'manual',
      signal: controller.signal,
    })
    if (
      response.redirected ||
      response.type === 'opaqueredirect' ||
      (response.status >= 300 && response.status < 400)
    ) {
      await response.body?.cancel().catch(() => {})
      throw new ProviderRequestError('REDIRECT', '供应商返回重定向，已拒绝跟随。')
    }
    if (!response.ok) {
      await response.body?.cancel().catch(() => {})
      throw new ProviderRequestError('HTTP_ERROR', `供应商返回 HTTP ${response.status}。`)
    }
    const text = await readLimitedText(response, MAX_RESPONSE_BYTES)
    let parsed: unknown
    try {
      parsed = JSON.parse(text) as unknown
    } catch {
      throw new ProviderRequestError('INVALID_RESPONSE', '供应商返回了无效的 JSON 响应。')
    }
    return normalizeModelEntries(parsed)
  } catch (error) {
    if (error instanceof ProviderRequestError) throw error
    if (timedOut) {
      throw new ProviderRequestError('TIMEOUT', `供应商请求超时（${timeoutMs} ms）。`)
    }
    const code = networkErrorCode(error)
    throw new ProviderRequestError(
      'NETWORK',
      `无法连接供应商${code ? `（${code}）` : ''}。`,
    )
  } finally {
    clearTimeout(timer)
  }
}
