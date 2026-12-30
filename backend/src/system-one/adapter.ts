import { readLimitedText } from '../studio/provider-runtime.js'
import { credentials, normalizeProfile, type Profile } from './config.js'
import type { LayaRuntime } from './laya-runtime.js'

export type Question =
  | { kind: 'choice'; prompt: string; options: Record<string, string> }
  | { kind: 'score'; prompt: string; levels: string[] }
  | { kind: 'binary'; prompt: string }

export interface Batch {
  state: Record<string, unknown>
  questions: Record<string, Question>
}

export type Answer =
  | { kind: 'choice'; value: string; probabilities: Record<string, number> }
  | { kind: 'score'; value: number; probabilities: Record<string, number> }
  | { kind: 'binary'; probabilityYes: number }

export interface BatchResult {
  reportedModel: string
  resolvedModel: string | null
  identity: 'matched' | 'routed' | 'unverified' | 'mismatch'
  answers: Record<string, Answer>
  issues: Record<string, string>
  signals: Record<
    string,
    { confidence: number | null; answerConfidence: number | null; jevConfidence: number | null }
  >
  usage: { inputTokens: number | null; outputTokens: number | null }
}

export interface SystemOneAdapter {
  evaluate(batch: Batch, signal: AbortSignal): Promise<BatchResult>
}

export class DecisionError extends Error {
  constructor(readonly reason: string) {
    super(reason)
  }
}

type ObjectMap = Record<string, unknown>
function object(value: unknown): value is ObjectMap {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

function probability(value: unknown): value is number {
  return typeof value === 'number' && value >= 0 && value <= 1
}

function tokenCount(value: unknown) {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0 ? value : null
}

function modelId(value: unknown): value is string {
  return (
    typeof value === 'string' && /^[\p{L}\p{N}][\p{L}\p{N}_./:@+-]{0,159}$/u.test(value) && !value.includes('..')
  )
}

function modelIdentity(
  profile: Profile,
  reported: string,
  routing: unknown,
): Pick<BatchResult, 'identity' | 'resolvedModel'> {
  if (profile.preset === 'laya') {
    const checkpoint = object(routing) ? routing.model : undefined
    const actual = modelId(checkpoint) ? checkpoint : reported === 'laya-rl-agent' ? null : reported
    if (actual === null) return { identity: 'unverified', resolvedModel: null }
    const requested = profile.model === 'ml' ? 'multilingual' : profile.model
    return {
      identity: !requested ? 'routed' : requested === actual ? 'matched' : 'mismatch',
      resolvedModel: actual,
    }
  }
  if (profile.preset === 'jev' && ['jev-latest', 'jev-preview'].includes(profile.model ?? '')) {
    if (reported === profile.model) return { identity: 'unverified', resolvedModel: null }
    return { identity: /^jev-\d+\.\d+\.\d+$/.test(reported) ? 'routed' : 'mismatch', resolvedModel: reported }
  }
  return { identity: profile.model === reported ? 'matched' : 'mismatch', resolvedModel: reported }
}

function decode(question: Question, answer: ObjectMap): Answer | null {
  if (question.kind === 'binary') {
    return answer.type === 'noul' && probability(answer.noul)
      ? { kind: 'binary', probabilityYes: answer.noul }
      : null
  }
  const distribution = answer.probabilities
  if (answer.type !== question.kind || !object(distribution)) return null
  const keys = Object.keys(question.kind === 'choice' ? question.options : question.levels)
  if (keys.length !== Object.keys(distribution).length) return null
  const probabilities: Record<string, number> = {}
  let sum = 0
  for (const key of keys) {
    const value = distribution[key]
    if (!probability(value)) return null
    probabilities[key] = value
    sum += value
  }
  if (Math.abs(sum - 1) > 0.001) return null
  if (question.kind === 'choice') {
    const value = answer.choice
    if (typeof value !== 'string' || !Object.hasOwn(probabilities, value)) return null
    if (probabilities[value]! < Math.max(...Object.values(probabilities)) - 0.01) return null
    return { kind: 'choice', value, probabilities }
  }
  const { score, legend } = answer
  if (!object(legend) || keys.some((key) => legend[key] !== question.levels[Number(key)])) return null
  if (typeof score !== 'number' || !Number.isFinite(score) || score < 0 || score > keys.length - 1) return null
  const expected = keys.reduce((sum, key) => sum + Number(key) * probabilities[key]!, 0)
  return Math.abs(expected - score) <= 0.01 ? { kind: 'score', value: score, probabilities } : null
}

export function decodeBatch(profile: Profile, batch: Batch, raw: unknown): BatchResult {
  if (!object(raw) || !modelId(raw.model) || !object(raw.answers)) throw new DecisionError('invalid_response')
  const identity = modelIdentity(profile, raw.model, raw.routing)
  const usage = object(raw.usage) ? raw.usage : {}
  if (Object.keys(raw.answers).some((id) => !Object.hasOwn(batch.questions, id)))
    throw new DecisionError('invalid_response')
  const answers: Record<string, Answer> = {}
  const issues: Record<string, string> = {}
  const signals: BatchResult['signals'] = {}
  const truncated = Array.isArray(usage.truncated_questions) ? usage.truncated_questions : []
  const allTruncated =
    Number(usage.state_tokens_dropped) > 0 ||
    (Number(usage.truncated) > 0 && !truncated.length) ||
    truncated.some((id) => !Object.hasOwn(batch.questions, id))
  for (const [id, question] of Object.entries(batch.questions)) {
    const item = raw.answers[id]
    const options = object(usage.options) ? usage.options[id] : undefined
    if (object(item)) {
      signals[id] = {
        confidence: probability(item.confidence) ? item.confidence : null,
        answerConfidence: probability(item.answer_confidence) ? item.answer_confidence : null,
        jevConfidence: probability(item.x_jev_confidence) ? item.x_jev_confidence : null,
      }
    }
    if (identity.identity === 'mismatch') issues[id] = 'model_mismatch'
    else if (allTruncated || truncated.includes(id)) issues[id] = 'truncated'
    else if (object(options) && Number(options.distinct) < Number(options.total)) issues[id] = 'ambiguous'
    else if (!object(item)) issues[id] = 'unsupported'
    else if (
      item.abstention === 'abstained' ||
      item.low_confidence === true ||
      item.abstain === true ||
      item.route === 'review'
    ) {
      issues[id] = 'abstained'
    } else {
      const answer = decode(question, item)
      if (answer) answers[id] = answer
      else issues[id] = 'invalid_response'
    }
  }
  return {
    ...identity,
    reportedModel: raw.model,
    answers,
    issues,
    signals,
    usage: { inputTokens: tokenCount(usage.input_tokens), outputTokens: tokenCount(usage.output_tokens) },
  }
}

function encode(question: Question) {
  const instructions = question.prompt
  if (question.kind === 'binary') return { type: 'noul', instructions }
  return {
    type: question.kind,
    instructions,
    criteria: question.kind === 'choice' ? question.options : question.levels,
  }
}

interface AdapterContext {
  port: number
  env: NodeJS.ProcessEnv
  runtime: LayaRuntime
}

function httpAdapter(profile: Profile, context: AdapterContext): SystemOneAdapter {
  return {
    async evaluate(batch, signal) {
      const current = normalizeProfile(profile, context.port)
      const access = credentials(current, context.env)
      if (access.credentialState === 'missing') throw new DecisionError('credential_missing')
      if (access.credentialState === 'url_mismatch') throw new DecisionError('url_mismatch')
      const local = current.managed ? await context.runtime.ensureReady(signal) : null
      const base = local ? local.baseUrl + '/v1' : current.baseUrl
      const url = new URL(base + '/systemone')
      // Pin the HTTP localhost alias to loopback even with a modified hosts file.
      if (url.hostname === 'localhost' && url.protocol === 'http:') url.hostname = '127.0.0.1'
      const key = local?.apiKey ?? access.apiKey
      const questions = Object.fromEntries(Object.entries(batch.questions).map(([id, q]) => [id, encode(q)]))
      signal.throwIfAborted()
      const response = await fetch(url, {
        method: 'POST',
        redirect: 'error',
        signal,
        headers: { 'Content-Type': 'application/json', ...(key ? { Authorization: `Bearer ${key}` } : {}) },
        body: JSON.stringify({ model: current.model ?? undefined, state: batch.state, questions }),
      })
      if (!response.ok) {
        await response.body?.cancel().catch(() => {})
        if ([401, 403].includes(response.status)) throw new DecisionError('unauthorized')
        if ([429, 529].includes(response.status)) throw new DecisionError('rate_limited')
        throw new DecisionError(response.status >= 500 ? 'unavailable' : 'unsupported')
      }
      try {
        const body = await readLimitedText(response, 1024 * 1024)
        const parsed = decodeBatch(current, batch, JSON.parse(body))
        if (
          key &&
          [parsed.reportedModel, parsed.resolvedModel].some(
            (id) => id === key || (key.length >= 8 && id?.includes(key)),
          )
        ) {
          throw new DecisionError('invalid_response')
        }
        return parsed
      } catch {
        throw new DecisionError('invalid_response')
      }
    },
  }
}

// Only trusted factories can supply a protocol implementation. Profiles select data, never executable code.
export const drivers: Record<Profile['driver'], (p: Profile, ctx: AdapterContext) => SystemOneAdapter> = {
  'systemone-http-v1': httpAdapter,
}
