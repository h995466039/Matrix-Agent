import { setTimeout as delay } from 'node:timers/promises'
import type { StudioModelDescriptor, StudioSelectedTarget, StudioUsage } from '../types/studio.js'

export interface ReplyAdapterRequest {
  generationId: string
  target: StudioSelectedTarget
  targetName: string
  model: Pick<StudioModelDescriptor, 'id' | 'version' | 'contextWindow'>
  body: string
  history: Array<{ role: 'user' | 'assistant'; text: string }>
}

export interface ReplyAdapterResult {
  text: string
  usage: StudioUsage
  requestId?: string
}

export interface ReplyAdapter {
  readonly name: string
  generate(
    request: ReplyAdapterRequest,
    signal: AbortSignal,
    onDelta: (text: string) => void | Promise<void>,
  ): Promise<ReplyAdapterResult>
}

export class FixtureReplyAdapter implements ReplyAdapter {
  readonly name = 'fixture'
  private readonly chunkDelayMs: number

  constructor(options: { chunkDelayMs?: number } = {}) {
    this.chunkDelayMs = options.chunkDelayMs ?? 8
  }

  async generate(
    request: ReplyAdapterRequest,
    signal: AbortSignal,
    onDelta: (text: string) => void | Promise<void>,
  ): Promise<ReplyAdapterResult> {
    const startedAt = Date.now()
    const body = request.body.trim()
    const text =
      request.target.kind === 'team'
        ? `Matrix 的分工建议：先确认目标与仓库范围，再拆分调查与执行。\n\n你提到：${body}`
        : request.target.kind === 'bot'
          ? `发布简报：根据当前已公开材料，关于「${body}」的要点已整理完成。`
          : `${request.targetName} 的回复：${body}`
    const chunks = splitChunks(text, 12)
    for (const chunk of chunks) {
      if (signal.aborted) throw abortError()
      if (this.chunkDelayMs > 0) await delay(this.chunkDelayMs, undefined, { signal })
      if (signal.aborted) throw abortError()
      await onDelta(chunk)
    }
    const generationMs = Math.max(1, Date.now() - startedAt)
    const inputTokens = Math.max(1, Math.ceil((body.length + 32) / 4))
    const outputTokens = Math.max(1, Math.ceil(text.length / 4))
    return {
      text,
      requestId: `fixture-${request.generationId}`,
      usage: {
        inputTokens,
        outputTokens,
        cachedInputTokens: 0,
        generationMs,
        contextWindow: request.model.contextWindow,
        source: 'estimate',
      },
    }
  }
}

export interface OpenAICompatibleAdapterOptions {
  endpoint: string
  apiKey?: string
  remoteModel: string
  requestTimeoutMs?: number
}

/**
 * Minimal OpenAI-compatible chat-completions streaming adapter. Providers are
 * configured by the caller (endpoint + optional bearer token) and never expose
 * credentials to public events or logs.
 */
export class OpenAICompatibleReplyAdapter implements ReplyAdapter {
  readonly name = 'openai-compatible'
  private readonly baseUrl: string
  private readonly apiKey: string
  private readonly remoteModel: string
  private readonly timeoutMs: number

  constructor(options: OpenAICompatibleAdapterOptions) {
    this.baseUrl = options.endpoint.replace(/\/+$/, '')
    this.apiKey = options.apiKey ?? ''
    this.remoteModel = options.remoteModel
    this.timeoutMs = options.requestTimeoutMs ?? 60_000
  }

  async generate(
    request: ReplyAdapterRequest,
    signal: AbortSignal,
    onDelta: (text: string) => void | Promise<void>,
  ): Promise<ReplyAdapterResult> {
    const controller = new AbortController()
    const timeout = setTimeout(() => controller.abort(), this.timeoutMs)
    const onAbort = () => controller.abort()
    signal.addEventListener('abort', onAbort)
    const startedAt = Date.now()
    try {
      const response = await fetch(`${this.baseUrl}/chat/completions`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          ...(this.apiKey ? { Authorization: `Bearer ${this.apiKey}` } : {}),
        },
        body: JSON.stringify({
          model: this.remoteModel,
          stream: true,
          messages: [
            ...request.history.map((entry) => ({ role: entry.role, content: entry.text })),
            { role: 'user', content: request.body },
          ],
        }),
        signal: controller.signal,
      })
      if (!response.ok || !response.body) {
        const detail = await response.text().catch(() => '')
        throw new Error(`Provider HTTP ${response.status}${detail ? `: ${detail.slice(0, 200)}` : ''}`)
      }
      let text = ''
      let usage: StudioUsage = {
        inputTokens: null,
        outputTokens: null,
        cachedInputTokens: null,
        generationMs: null,
        contextWindow: request.model.contextWindow ?? null,
        source: 'provider',
      }
      const decoder = new TextDecoder()
      let buffer = ''
      for await (const chunk of response.body as unknown as AsyncIterable<Uint8Array>) {
        buffer += decoder.decode(chunk, { stream: true })
        const lines = buffer.split(/\r?\n/)
        buffer = lines.pop() ?? ''
        for (const rawLine of lines) {
          const line = rawLine.trim()
          if (!line.startsWith('data:')) continue
          const data = line.slice(5).trim()
          if (!data || data === '[DONE]') continue
          let parsed: Record<string, unknown>
          try {
            parsed = JSON.parse(data) as Record<string, unknown>
          } catch {
            continue
          }
          const choices = parsed.choices as Array<{ delta?: { content?: string } }> | undefined
          const delta = choices?.[0]?.delta?.content
          if (typeof delta === 'string' && delta.length > 0) {
            text += delta
            await onDelta(delta)
          }
          const rawUsage = parsed.usage as Record<string, unknown> | undefined
          if (rawUsage) {
            const promptTokens = numberOrNull(rawUsage.prompt_tokens)
            const completionTokens = numberOrNull(rawUsage.completion_tokens)
            const cached = numberOrNull(
              (rawUsage.prompt_tokens_details as Record<string, unknown> | undefined)?.cached_tokens ??
                rawUsage.cached_input_tokens,
            )
            usage = {
              inputTokens: promptTokens,
              outputTokens: completionTokens,
              cachedInputTokens: cached,
              generationMs: Math.max(1, Date.now() - startedAt),
              contextWindow: request.model.contextWindow ?? null,
              source: 'provider',
            }
          }
        }
      }
      if (!text) {
        throw new Error('Provider returned an empty response')
      }
      return { text, usage }
    } finally {
      clearTimeout(timeout)
      signal.removeEventListener('abort', onAbort)
    }
  }
}

function numberOrNull(value: unknown): number | null {
  return typeof value === 'number' && Number.isFinite(value) ? value : null
}

function splitChunks(text: string, size: number): string[] {
  const chunks: string[] = []
  for (let index = 0; index < text.length; index += size) {
    chunks.push(text.slice(index, index + size))
  }
  return chunks
}

function abortError(): Error {
  const error = new Error('Aborted')
  error.name = 'AbortError'
  return error
}
