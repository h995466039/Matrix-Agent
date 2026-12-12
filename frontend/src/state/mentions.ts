/**
 * Composer mention helpers (`@repo`): pure text math so the canvas only wires
 * state and the behaviour can be reasoned about (and later tested) in isolation.
 */

export interface MentionMatch {
  /** Index where the "@" starts. */
  start: number
  query: string
}

export function matchMention(text: string, caret: number): MentionMatch | null {
  if (caret < 0) return null
  const match = /(^|\s)@([a-z0-9_-]*)$/i.exec(text.slice(0, caret))
  if (!match) return null
  return { start: caret - match[2].length - 1, query: match[2].toLowerCase() }
}

export function filterMentionOptions<T extends { code: string }>(
  nodes: T[],
  query: string | null,
  limit = 6,
): T[] {
  if (query === null) return []
  return nodes.filter((node) => node.code.toLowerCase().startsWith(query)).slice(0, limit)
}

export function insertMention(
  text: string,
  caret: number,
  start: number,
  code: string,
): { text: string; caret: number } {
  const next = `${text.slice(0, start)}@${code} ${text.slice(caret)}`
  return { text: next, caret: start + code.length + 2 }
}