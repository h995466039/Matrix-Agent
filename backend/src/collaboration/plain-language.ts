/**
 * Deterministic plain-language gate for collaboration messages.
 *
 * The prompt asks agents to write like a colleague in a group chat, but a model
 * can ignore it. This module is the part that cannot be ignored: it removes
 * pasted code, stack traces and log lines, then reports technical wording so the
 * UI can flag it. It never rewrites the meaning of a sentence — a human still
 * decides whether a message is clear.
 */

export const JARGON_TERMS = [
  'handoff', 'worktree', 'thread', 'runid', 'artifact', 'checksum', 'dag',
  'upstream', 'downstream', 'payload', 'schema', 'outbox', 'manifest',
  'refactor', 'commit sha', 'diff hunks',
] as const

export interface PlainMessage {
  text: string
  /** Code fences, stack frames or log lines were removed. */
  removedCode: boolean
  /** Technical words that survived; shown to the operator, never auto-rewritten. */
  jargon: string[]
}

const FENCED_CODE = /```[\s\S]*?(?:```|$)/g
const STACK_FRAME = /^\s*at\s+.+\(?.+:\d+(?::\d+)?\)?\s*$/
const TRACEBACK = /^\s*Traceback \(most recent call last\)/
const LOG_LINE = /^\s*(?:\[\d{4}-\d{2}-\d{2}[T ]|\d{4}-\d{2}-\d{2}T\d{2}:\d{2}|ts=\d|\d{2}:\d{2}:\d{2}[.,]\d{3})/
const LONG_JSON = /^\s*[{[][\s\S]{400,}[}\]]\s*$/

/** Strip machine output, keep the sentence a teammate wrote. */
export function stripMachineOutput(value: string): { text: string; removed: boolean } {
  let removed = false
  let text = value.replace(FENCED_CODE, () => {
    removed = true
    return ''
  })
  const kept: string[] = []
  for (const line of text.split('\n')) {
    if (STACK_FRAME.test(line) || TRACEBACK.test(line) || LOG_LINE.test(line) ||
        (line.length > 400 && LONG_JSON.test(line))) {
      removed = true
      continue
    }
    kept.push(line)
  }
  text = kept.join('\n').replace(/\n{3,}/g, '\n\n').trim()
  return { text, removed }
}

export function findJargon(value: string): string[] {
  const lower = value.toLowerCase()
  const found: string[] = []
  for (const term of JARGON_TERMS) {
    const pattern = new RegExp(`(^|[^a-z0-9])${term.replace(/ /g, '\\s+')}([^a-z0-9]|$)`, 'i')
    if (pattern.test(lower)) found.push(term)
  }
  return found
}

export function plainMessage(value: string): PlainMessage {
  const { text, removed } = stripMachineOutput(value)
  return { text, removedCode: removed, jargon: findJargon(text) }
}

/** Rebuild a headline a human can scan. Prefer the agent's own first sentence,
 * but drop a headline that is only jargon or longer than a tab label. */
export function plainTopic(topic: string | undefined, body: string, maxChars = 40): string | undefined {
  const explicit = (topic ?? '').replace(/\s+/g, ' ').trim()
  if (explicit && !findJargon(explicit).length && explicit.length <= maxChars) return explicit
  const sentence = body
    .split(/\n|(?<=[。！？.!?])\s/)
    .map(line => line.replace(/^[#>*\-\d.)\s]+/, '').trim())
    .find(line => line.length > 1 && !findJargon(line).length)
  if (!sentence) return undefined
  return sentence.length > maxChars ? `${sentence.slice(0, maxChars - 1)}…` : sentence.replace(/[。！？.!?]+$/, '')
}
