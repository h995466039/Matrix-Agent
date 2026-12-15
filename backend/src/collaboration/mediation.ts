/**
 * Agent-to-agent message mediation.
 *
 * A collaboration core decides what each message *means to a human* and ships
 * that beside the untouched precise facts. The rewrite is never trusted on its
 * own: every identifier, path, status code and constant found in the original
 * must survive in the mediated text, otherwise the message falls back to the
 * original and is flagged. Enabling a mediator never blocks collaboration.
 *
 * Wire contract (one process, one JSON document in and out):
 *   argv[2] -> manifest.json  { schemaVersion, language, mission, messages[] }
 *   stdout  -> { schemaVersion, messages: [{ index, plain, facts[], ask? }] }
 * Limits: 120 s, 256 KiB stdout, 12 messages per call. Measured on a local PI
 * with deepseek-flash: six messages take about 25 s, so the timeout is sized for
 * a full batch rather than a single sentence.
 */
import fs from 'node:fs'
import path from 'node:path'
import { z } from 'zod'
import type { RuntimeEnvironment } from '../env.js'
import { runCommandCapture } from '../process.js'
import { nowIso, parseJson } from '../util.js'
import { findJargon, stripMachineOutput } from './plain-language.js'

export const MEDIATION_SCHEMA_VERSION = 1
export const MEDIATION_MAX_CHARS = 240
export const MEDIATION_MAX_FACTS = 6
export const MEDIATION_MAX_BATCH = 12
export const MEDIATION_CHUNK = 4
export const MEDIATION_CONCURRENCY = 2

export interface MediationInput {
  index: number
  from: string
  to: string
  type: string
  topic?: string
  body: string
}

export interface MediatedMessage {
  plain: string
  facts: string[]
  ask?: string
}

interface Manifest {
  schemaVersion: number
  language: string
  mission: { code: string; name: string }
  messages: Array<{ index: number; from: string; to: string; type: string; topic: string; body: string }>
}

const responseSchema = z.object({
  schemaVersion: z.number(),
  messages: z.array(z.object({
    index: z.number().int().nonnegative(),
    plain: z.string(),
    facts: z.array(z.string()).optional(),
    ask: z.string().optional(),
  })).max(MEDIATION_MAX_BATCH),
})

/**
 * Precise tokens a rewrite must not lose: identifiers, endpoints, status
 * codes, constants, file names and backticked code.
 */
export function preciseTokens(text: string): string[] {
  const found = new Set<string>()
  const patterns = [
    /`([^`\n]{1,120})`/g,
    /(?:^|[\s(（`])(\/[A-Za-z0-9_.~/-]*[A-Za-z0-9_}])/g,
    /\b[A-Z][A-Z0-9]*_[A-Z0-9_]+\b/g,
    /\b[a-z][a-zA-Z0-9]*[A-Z][a-zA-Z0-9]*\b/g,
    /\b[1-5]\d{2}\b/g,
    /\b[A-Za-z0-9_-]+\.(?:ts|tsx|js|mjs|json|ya?ml|md|sql|py|go|rs|css|html)\b/g,
  ]
  for (const pattern of patterns) {
    for (const match of text.matchAll(pattern)) {
      const token = (match[1] ?? match[0]).trim()
      if (token.length >= 2) found.add(token)
    }
  }
  return [...found]
}

export interface MediationCheck {
  ok: boolean
  errors: string[]
}

/** Deterministic acceptance test for one rewrite. */
export function checkMediation(original: string, candidate: MediatedMessage): MediationCheck {
  const errors: string[] = []
  const plain = candidate.plain.replace(/\s+/g, ' ').trim()
  if (!plain) errors.push('plain language text is empty')
  if (plain.length > MEDIATION_MAX_CHARS) errors.push(`plain text exceeds ${MEDIATION_MAX_CHARS} characters`)
  if (/```/.test(plain)) errors.push('plain text contains a code fence')
  if (findJargon(plain).length) errors.push(`plain text still uses ${findJargon(plain).join(', ')}`)
  if (candidate.facts.length > MEDIATION_MAX_FACTS) errors.push(`more than ${MEDIATION_MAX_FACTS} facts`)
  for (const fact of candidate.facts) {
    if (!fact.trim() || fact.length > 200) errors.push('a fact is empty or longer than 200 characters')
    if (/```/.test(fact)) errors.push('a fact contains a code fence')
  }
  // Precision guard: a rewrite may not drop something the peer has to act on.
  const covered = `${plain} ${candidate.facts.join(' ')}`.toLowerCase()
  for (const token of preciseTokens(original)) {
    if (!covered.includes(token.toLowerCase())) errors.push(`rewrite dropped "${token}"`)
  }
  return { ok: errors.length === 0, errors }
}

/** Optional collaboration core. Unconfigured means the deterministic gate only. */
export class MessageMediator {
  private readonly runner?: string
  private readonly runnerDigest?: string

  constructor(
    private readonly env: RuntimeEnvironment,
    private readonly logger: { warn: (obj: unknown, message: string) => void },
  ) {
    const file = env.mediatorCommand
    if (!file || !path.isAbsolute(file) || !/\.[cm]?js$/i.test(file)) return
    try {
      if (!fs.lstatSync(file).isFile()) return
      this.runner = fs.realpathSync.native(file)
      this.runnerDigest = fs.statSync(this.runner).size.toString()
    } catch {
      /* Configuration errors surface as "mediation unavailable", never a crash. */
    }
  }

  get enabled(): boolean {
    return Boolean(this.runner)
  }

  async mediate(input: {
    language: string
    mission: { code: string; name: string }
    messages: MediationInput[]
  }): Promise<{ results: Map<number, MediatedMessage>; error?: string }> {
    const results = new Map<number, MediatedMessage>()
    if (!this.runner || input.messages.length === 0) return { results }
    const batch = input.messages.slice(0, MEDIATION_MAX_BATCH)
    // Chunk so one slow request cannot hold every message, and run a couple of
    // chunks together. A 12-message batch was measured at 13 s to 67 s as one
    // call, which is too variable to keep the operator waiting on.
    const chunks: MediationInput[][] = []
    for (let i = 0; i < batch.length; i += MEDIATION_CHUNK) chunks.push(batch.slice(i, i + MEDIATION_CHUNK))
    const errors: string[] = []
    let next = 0
    const worker = async (): Promise<void> => {
      while (next < chunks.length) {
        const chunk = chunks[next++]
        if (!chunk) return
        const outcome = await this.runChunk(chunk, input)
        if (outcome.error) errors.push(outcome.error)
        for (const [index, value] of outcome.results) results.set(index, value)
      }
    }
    await Promise.all(Array.from({ length: Math.min(MEDIATION_CONCURRENCY, chunks.length) }, worker))
    return { results, ...(errors.length ? { error: errors[0] } : {}) }
  }

  private async runChunk(
    batch: MediationInput[],
    input: { language: string; mission: { code: string; name: string } },
  ): Promise<{ results: Map<number, MediatedMessage>; error?: string }> {
    const results = new Map<number, MediatedMessage>()
    let dir: string | undefined
    try {
      dir = fs.mkdtempSync(path.join(fs.realpathSync.native(this.env.tempDir), 'mediate-'))
      const manifest: Manifest = {
        schemaVersion: MEDIATION_SCHEMA_VERSION,
        language: input.language,
        mission: input.mission,
        messages: batch.map(item => ({
          index: item.index, from: item.from, to: item.to, type: item.type,
          topic: item.topic ?? '', body: item.body,
        })),
      }
      const file = path.join(dir, 'manifest.json')
      fs.writeFileSync(file, JSON.stringify(manifest), { mode: 0o600, flag: 'wx' })
      const result = await runCommandCapture(process.execPath, [this.runner!, file], {
        cwd: dir,
        env: Object.fromEntries(Object.entries(process.env).filter(([key]) =>
          /^(PATH|PATHEXT|SystemRoot|SystemDrive|WINDIR|ComSpec|LANG|LC_ALL)$/i.test(key))),
        timeoutMs: 120_000,
        maxOutputBytes: 256 * 1024,
      })
      if (result.timedOut) return { results, error: '协作核心审核超时' }
      if (result.exitCode !== 0) return { results, error: '协作核心审核失败' }
      const parsed = responseSchema.safeParse(parseJson<unknown>(result.stdout, null))
      if (!parsed.success) return { results, error: '协作核心返回格式不正确' }
      const byIndex = new Map(batch.map(item => [item.index, item]))
      for (const candidate of parsed.data.messages) {
        const original = byIndex.get(candidate.index)
        if (!original) continue
        const normalized: MediatedMessage = {
          plain: candidate.plain.replace(/\s+/g, ' ').trim(),
          facts: (candidate.facts ?? []).map(fact => fact.trim()).filter(Boolean),
          ...(candidate.ask?.trim() ? { ask: candidate.ask.trim() } : {}),
        }
        const check = checkMediation(original.body, normalized)
        if (!check.ok) {
          this.logger.warn({ index: candidate.index, errors: check.errors }, 'Mediated message rejected')
          continue
        }
        results.set(candidate.index, normalized)
      }
      return { results }
    } catch (error) {
      this.logger.warn({ err: error }, 'Message mediation failed; falling back to the original text')
      return { results, error: '协作核心审核不可用' }
    } finally {
      if (dir) fs.rmSync(dir, { recursive: true, force: true, maxRetries: 3 })
    }
  }
}

/** Remove machine output before anything else sees the text. */
export function cleanForMediation(body: string): string {
  return stripMachineOutput(body).text
}

export function mediationStamp(mediator: 'command' | 'fallback', plain: string, facts: string[]) {
  return { mediator, plain, facts, at: nowIso() }
}
