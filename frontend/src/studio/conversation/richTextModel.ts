/**
 * Pure parser for the lightweight rich text renderer used in conversation
 * messages. Fenced code blocks are extracted first (CRLF normalized, untagged
 * fences supported, longer fences and unclosed fences handled), then the
 * remaining text is parsed as a small, safe Markdown subset: headings,
 * paragraphs with preserved line breaks, unordered/ordered lists (with basic
 * nesting and optional task checkboxes), blockquotes, horizontal rules, GFM
 * pipe tables, and inline emphasis/code/links.
 *
 * No runtime imports so unit tests can load this file directly with node.
 */

export type RichTextBlock =
  | { kind: 'text'; text: string }
  | { kind: 'code'; lang: string; code: string }

const MAX_LANGUAGE_LABEL = 24

function cleanLanguage(raw: string): string {
  let cleaned = ''
  for (const char of raw) {
    const code = char.codePointAt(0) ?? 0
    if (code < 32 || code === 127 || char === '`') continue
    cleaned += char
  }
  return cleaned.trim().slice(0, MAX_LANGUAGE_LABEL)
}

export function parseRichTextBlocks(input: string): RichTextBlock[] {
  const blocks: RichTextBlock[] = []
  if (!input) return blocks
  const text = input.replace(/\r\n?/g, '\n')
  let cursor = 0
  while (cursor < text.length) {
    const start = text.indexOf('```', cursor)
    if (start === -1) {
      blocks.push({ kind: 'text', text: text.slice(cursor) })
      break
    }
    if (start > cursor) {
      blocks.push({ kind: 'text', text: text.slice(cursor, start) })
    }

    let fenceLength = 3
    while (text[start + fenceLength] === '`') fenceLength += 1
    const fence = '`'.repeat(fenceLength)
    let lang = ''
    let bodyStart = start + fenceLength

    const newline = text.indexOf('\n', bodyStart)
    if (newline !== -1) {
      const firstLine = text.slice(bodyStart, newline)
      // A closing fence can never be consumed as an opening fence: opening
      // fences are only visited while scanning forward. An opening fence line
      // is either empty (untagged code) or carries a language label. Either way
      // the body begins on the next line, so untagged fences no longer render a
      // spurious blank first line or copy a leading newline.
      if (!firstLine.includes('`')) {
        lang = cleanLanguage(firstLine)
        bodyStart = newline + 1
      }
    }

    // Prefer a closing fence on its own line with at least the same number of
    // backticks. Fall back to an inline closing fence for compatibility with
    // older inline-style messages such as ```code```.
    const closingRe = new RegExp('^`{' + fenceLength + ',}[ \\t]*$', 'gm')
    closingRe.lastIndex = bodyStart
    const closingMatch = closingRe.exec(text)
    let closeStart = -1
    let closeEnd = -1
    if (closingMatch) {
      closeStart = closingMatch.index
      closeEnd = closingMatch.index + closingMatch[0].length
    } else {
      const inlineClose = text.indexOf(fence, bodyStart)
      if (inlineClose !== -1) {
        closeStart = inlineClose
        closeEnd = inlineClose + fenceLength
      }
    }

    const end = closeStart === -1 ? text.length : closeStart
    const code = text.slice(bodyStart, end).replace(/\n$/, '')
    blocks.push({ kind: 'code', lang, code })

    if (closeStart === -1) break
    cursor = closeEnd
    if (text[cursor] === '\n') cursor += 1
  }
  return blocks
}

/* -------------------------------------------------------------------------- */
/* Document AST                                                               */
/* -------------------------------------------------------------------------- */

export const CODE_COLLAPSE_LINE_THRESHOLD = 18
export const CODE_COLLAPSE_CHAR_THRESHOLD = 1400

export function shouldCollapseCode(code: string): boolean {
  if (!code) return false
  const normalized = code.replace(/\r\n?/g, '\n')
  if (normalized.length > CODE_COLLAPSE_CHAR_THRESHOLD) return true
  let lines = 1
  for (let i = 0; i < normalized.length; i += 1) {
    if (normalized[i] === '\n') lines += 1
  }
  return lines > CODE_COLLAPSE_LINE_THRESHOLD
}

export type InlineToken =
  | { kind: 'text'; text: string }
  | { kind: 'code'; code: string }
  | { kind: 'strong'; children: InlineToken[] }
  | { kind: 'em'; children: InlineToken[] }
  | { kind: 'del'; children: InlineToken[] }
  | { kind: 'link'; href: string; children: InlineToken[] }

export type TableAlign = 'left' | 'center' | 'right' | null

export interface ListItem {
  inlines: InlineToken[]
  /** null for regular items, true/false for task-list items. */
  checked: boolean | null
  children: MarkdownBlock[]
}

export type MarkdownBlock =
  | { kind: 'paragraph'; inlines: InlineToken[] }
  | { kind: 'heading'; level: 1 | 2 | 3 | 4; inlines: InlineToken[] }
  | { kind: 'list'; ordered: boolean; start: number; items: ListItem[] }
  | { kind: 'blockquote'; blocks: MarkdownBlock[] }
  | { kind: 'table'; align: TableAlign[]; header: InlineToken[][]; rows: InlineToken[][][] }
  | { kind: 'rule' }

export interface RichTextCodeBlock {
  kind: 'code'
  lang: string
  code: string
  collapsible: boolean
}

export type RichTextNode = MarkdownBlock | RichTextCodeBlock

export function inlinePlainText(tokens: InlineToken[]): string {
  let output = ''
  for (const token of tokens) {
    if (token.kind === 'text') output += token.text
    else if (token.kind === 'code') output += token.code
    else output += inlinePlainText(token.children)
  }
  return output
}

/* -------------------------------------------------------------------------- */
/* URL safety                                                                 */
/* -------------------------------------------------------------------------- */

const SAFE_LINK_PROTOCOLS = new Set(['http:', 'https:', 'mailto:'])

function hasUnsafeUrlCharacter(url: string): boolean {
  for (const char of url) {
    const code = char.codePointAt(0) ?? 0
    if (code <= 0x20 || code === 0x7f) return true
  }
  return false
}

/**
 * Returns the trimmed destination when it is an absolute http(s) or mailto
 * URL without whitespace/control characters; otherwise null.
 */
export function sanitizeLinkUrl(raw: string): string | null {
  let url = raw.trim()
  if (url.startsWith('<') && url.endsWith('>')) url = url.slice(1, -1).trim()
  if (!url) return null
  if (hasUnsafeUrlCharacter(url)) return null
  if (!/^https?:\/\//i.test(url) && !/^mailto:/i.test(url)) return null
  try {
    const parsed = new URL(url)
    if (!SAFE_LINK_PROTOCOLS.has(parsed.protocol.toLowerCase())) return null
    if ((parsed.protocol === 'http:' || parsed.protocol === 'https:') && !parsed.hostname) {
      return null
    }
    if (parsed.protocol === 'mailto:' && !parsed.pathname) return null
  } catch {
    return null
  }
  return url
}

/* -------------------------------------------------------------------------- */
/* Inline parser                                                              */
/* -------------------------------------------------------------------------- */

const ESCAPABLE = new Set([
  '\\',
  '`',
  '*',
  '_',
  '~',
  '[',
  ']',
  '(',
  ')',
  '|',
  '#',
  '>',
  '-',
  '+',
  '.',
  '!',
])
const WORD_CHAR = /[A-Za-z0-9]/
const BARE_URL_START = /^https?:\/\//i
const TRAILING_URL_PUNCTUATION = /[.,;:!?'"`。，；：！？]/

function pushText(tokens: InlineToken[], text: string): void {
  if (!text) return
  const last = tokens[tokens.length - 1]
  if (last && last.kind === 'text') last.text += text
  else tokens.push({ kind: 'text', text })
}

function countRun(text: string, index: number, char: string): number {
  let length = 0
  while (text[index + length] === char) length += 1
  return length
}

function findBacktickClose(text: string, from: number, count: number): number {
  let i = from
  while (i < text.length) {
    const ch = text[i]
    if (ch === '\n') return -1
    if (ch === '`') {
      const run = countRun(text, i, '`')
      if (run === count) return i
      i += run
      continue
    }
    i += 1
  }
  return -1
}

/** Returns the index after a closed inline code span starting at index, or index itself. */
function skipInlineCode(text: string, index: number): number {
  if (text[index] !== '`') return index
  const count = countRun(text, index, '`')
  const close = findBacktickClose(text, index + count, count)
  return close === -1 ? index : close + count
}

function isWordChar(ch: string | undefined): boolean {
  return ch !== undefined && WORD_CHAR.test(ch)
}

function canOpenEmphasis(text: string, index: number, run: number, char: string): boolean {
  const prev = index > 0 ? text[index - 1] : undefined
  const next = text[index + run]
  if (next === undefined || /\s/.test(next)) return false
  if (char === '_' && isWordChar(prev)) return false
  return true
}

function canCloseEmphasis(text: string, index: number, run: number, char: string): boolean {
  const prev = index > 0 ? text[index - 1] : undefined
  const next = text[index + run]
  if (prev === undefined || /\s/.test(prev)) return false
  if (char === '_' && isWordChar(next)) return false
  return true
}

/**
 * Finds the start index of a closing delimiter run for an emphasis opener.
 * Supports combined runs such as `*italic **bold***` and `**bold *italic***`.
 */
function findEmphasisClose(
  text: string,
  from: number,
  char: string,
  openRun: number,
): number {
  let i = from
  while (i < text.length) {
    const ch = text[i]
    if (ch === '\\') {
      i += 2
      continue
    }
    if (ch === '`') {
      const after = skipInlineCode(text, i)
      if (after !== i) {
        i = after
        continue
      }
      i += countRun(text, i, '`')
      continue
    }
    if (ch === char) {
      const run = countRun(text, i, char)
      let allowed = false
      if (char === '~') {
        allowed = run === openRun
      } else if (openRun === 1) {
        allowed = run === 1 || run === 3
      } else if (openRun === 2) {
        allowed = run === 2 || run === 3
      } else if (openRun === 3) {
        allowed = run === 3
      }
      if (allowed) {
        const closeStart = i + (run - openRun)
        if (closeStart > from && canCloseEmphasis(text, closeStart, openRun, char)) {
          return closeStart
        }
      }
      i += run
      continue
    }
    i += 1
  }
  return -1
}

function findLinkLabelEnd(text: string, openIndex: number): number {
  let depth = 0
  let i = openIndex + 1
  while (i < text.length) {
    const ch = text[i]
    if (ch === '\\') {
      i += 2
      continue
    }
    if (ch === '`') {
      const after = skipInlineCode(text, i)
      if (after !== i) {
        i = after
        continue
      }
      i += countRun(text, i, '`')
      continue
    }
    if (ch === '[') {
      depth += 1
      i += 1
      continue
    }
    if (ch === ']') {
      if (depth === 0) return i
      depth -= 1
      i += 1
      continue
    }
    i += 1
  }
  return -1
}

function findLinkDestination(
  text: string,
  openParen: number,
): { raw: string; end: number } | null {
  let i = openParen + 1
  while (i < text.length && (text[i] === ' ' || text[i] === '\t')) i += 1

  if (text[i] === '<') {
    let j = i + 1
    while (j < text.length) {
      if (text[j] === '\\' && j + 1 < text.length) {
        j += 2
        continue
      }
      if (text[j] === '>') break
      if (text[j] === '\n' || text[j] === '<') return null
      j += 1
    }
    if (text[j] !== '>') return null
    const raw = text.slice(i, j + 1)
    i = j + 1
    while (i < text.length && (text[i] === ' ' || text[i] === '\t')) i += 1
    if (text[i] !== ')') return null
    return { raw, end: i + 1 }
  }

  let depth = 0
  const start = i
  while (i < text.length) {
    const ch = text[i]
    if (ch === '\\' && i + 1 < text.length) {
      i += 2
      continue
    }
    if (ch === '\n') return null
    if (ch === '(') {
      depth += 1
      i += 1
      continue
    }
    if (ch === ')') {
      if (depth === 0) {
        return { raw: text.slice(start, i), end: i + 1 }
      }
      depth -= 1
      i += 1
      continue
    }
    i += 1
  }
  return null
}

function countOccurrences(text: string, char: string): number {
  let count = 0
  for (let i = 0; i < text.length; i += 1) {
    if (text[i] === char) count += 1
  }
  return count
}

function trimBareUrl(candidate: string): string {
  let url = candidate
  while (url.length > 0) {
    const last = url[url.length - 1]
    if (TRAILING_URL_PUNCTUATION.test(last)) {
      url = url.slice(0, -1)
      continue
    }
    if (last === ')' && countOccurrences(url, ')') > countOccurrences(url, '(')) {
      url = url.slice(0, -1)
      continue
    }
    if (last === ']' && countOccurrences(url, ']') > countOccurrences(url, '[')) {
      url = url.slice(0, -1)
      continue
    }
    if (last === '}' && countOccurrences(url, '}') > countOccurrences(url, '{')) {
      url = url.slice(0, -1)
      continue
    }
    if (last === '）' || last === '】' || last === '》' || last === '」' || last === '』') {
      url = url.slice(0, -1)
      continue
    }
    break
  }
  return url
}

export function parseInlineTokens(text: string): InlineToken[] {
  return parseInline(text, false)
}

function parseInline(text: string, inLink: boolean): InlineToken[] {
  const tokens: InlineToken[] = []
  let i = 0

  while (i < text.length) {
    const ch = text[i]

    if (ch === '\\') {
      const next = text[i + 1]
      if (next !== undefined && ESCAPABLE.has(next)) {
        pushText(tokens, next)
        i += 2
        continue
      }
      pushText(tokens, '\\')
      i += 1
      continue
    }

    if (ch === '`') {
      const run = countRun(text, i, '`')
      const close = findBacktickClose(text, i + run, run)
      if (close !== -1) {
        const raw = text.slice(i + run, close)
        const code =
          raw.length >= 2 && raw.startsWith(' ') && raw.endsWith(' ') && raw.trim().length > 0
            ? raw.slice(1, -1)
            : raw
        tokens.push({ kind: 'code', code })
        i = close + run
        continue
      }
      pushText(tokens, text.slice(i, i + run))
      i += run
      continue
    }

    if (!inLink && ch === '[') {
      const labelEnd = findLinkLabelEnd(text, i)
      if (labelEnd !== -1 && text[labelEnd + 1] === '(') {
        const destination = findLinkDestination(text, labelEnd + 1)
        if (destination) {
          const href = sanitizeLinkUrl(destination.raw)
          if (href) {
            const label = text.slice(i + 1, labelEnd)
            const children = parseInline(label, true)
            if (children.length > 0) {
              tokens.push({ kind: 'link', href, children })
              i = destination.end
              continue
            }
          }
          // Unsafe or empty-label links stay as literal plain text.
          pushText(tokens, text.slice(i, destination.end))
          i = destination.end
          continue
        }
      }
      pushText(tokens, '[')
      i += 1
      continue
    }

    if (
      !inLink &&
      (ch === 'h' || ch === 'H') &&
      BARE_URL_START.test(text.slice(i, i + 8)) &&
      (i === 0 || !WORD_CHAR.test(text[i - 1]))
    ) {
      let end = i
      while (end < text.length) {
        const candidateChar = text[end]
        if (/[\s<>"'`*]/.test(candidateChar)) break
        end += 1
      }
      const raw = trimBareUrl(text.slice(i, end))
      const href = raw ? sanitizeLinkUrl(raw) : null
      if (href) {
        tokens.push({
          kind: 'link',
          href,
          children: [{ kind: 'text', text: href }],
        })
        i += raw.length
        continue
      }
    }

    if (ch === '~') {
      const run = countRun(text, i, '~')
      if (run === 2 && canOpenEmphasis(text, i, 2, ch)) {
        const close = findEmphasisClose(text, i + 2, ch, 2)
        if (close !== -1) {
          tokens.push({
            kind: 'del',
            children: parseInline(text.slice(i + 2, close), inLink),
          })
          i = close + 2
          continue
        }
      }
      pushText(tokens, text.slice(i, i + run))
      i += run
      continue
    }

    if (ch === '*' || ch === '_') {
      const run = countRun(text, i, ch)
      if (run === 3) {
        if (canOpenEmphasis(text, i, 3, ch)) {
          const close = findEmphasisClose(text, i + 3, ch, 3)
          if (close !== -1) {
            const inner = parseInline(text.slice(i + 3, close), inLink)
            tokens.push({
              kind: 'strong',
              children: [{ kind: 'em', children: inner }],
            })
            i = close + 3
            continue
          }
        }
        pushText(tokens, text.slice(i, i + 3))
        i += 3
        continue
      }
      if (run === 2) {
        if (canOpenEmphasis(text, i, 2, ch)) {
          const close = findEmphasisClose(text, i + 2, ch, 2)
          if (close !== -1) {
            tokens.push({
              kind: 'strong',
              children: parseInline(text.slice(i + 2, close), inLink),
            })
            i = close + 2
            continue
          }
        }
        pushText(tokens, text.slice(i, i + 2))
        i += 2
        continue
      }
      if (run === 1 && canOpenEmphasis(text, i, 1, ch)) {
        const close = findEmphasisClose(text, i + 1, ch, 1)
        if (close !== -1) {
          tokens.push({
            kind: 'em',
            children: parseInline(text.slice(i + 1, close), inLink),
          })
          i = close + 1
          continue
        }
      }
      pushText(tokens, text.slice(i, i + run))
      i += run
      continue
    }

    pushText(tokens, ch)
    i += 1
  }

  return tokens
}

/* -------------------------------------------------------------------------- */
/* Block parser                                                               */
/* -------------------------------------------------------------------------- */

const RULE_RE = /^ {0,3}(?:(?:\*[ \t]*){3,}|(?:-[ \t]*){3,}|(?:_[ \t]*){3,})$/

function matchHeading(line: string): { level: 1 | 2 | 3 | 4; text: string } | null {
  const match = /^ {0,3}(#{1,6})(?=[ \t]|$)(.*)$/.exec(line)
  if (!match) return null
  const hashes = match[1]
  if (hashes.length > 4) return null
  let content = match[2].trim()
  content = content.replace(/[ \t]+#+[ \t]*$/, '').trimEnd()
  return { level: hashes.length as 1 | 2 | 3 | 4, text: content }
}

function matchBlockquoteLine(line: string): string | null {
  const match = /^ {0,3}>[ \t]?(.*)$/.exec(line)
  return match ? match[1] : null
}

function hasUnescapedPipe(line: string): boolean {
  for (let i = 0; i < line.length; i += 1) {
    if (line[i] === '\\') {
      i += 1
      continue
    }
    if (line[i] === '|') return true
  }
  return false
}

function splitTableRow(line: string): string[] | null {
  const trimmed = line.trim()
  if (!trimmed || !hasUnescapedPipe(trimmed)) return null
  const parts: string[] = []
  let current = ''
  let lastSeparatorAtEnd = false
  for (let i = 0; i < trimmed.length; i += 1) {
    const ch = trimmed[i]
    if (ch === '\\' && trimmed[i + 1] === '|') {
      current += '|'
      i += 1
      lastSeparatorAtEnd = false
      continue
    }
    if (ch === '|') {
      parts.push(current)
      current = ''
      lastSeparatorAtEnd = i === trimmed.length - 1
      continue
    }
    current += ch
    lastSeparatorAtEnd = false
  }
  parts.push(current)
  if (trimmed.startsWith('|')) parts.shift()
  if (lastSeparatorAtEnd) parts.pop()
  if (parts.length === 0) return null
  return parts.map((cell) => cell.trim())
}

function parseTableStart(
  lines: string[],
  index: number,
): { header: string[]; align: TableAlign[]; next: number } | null {
  if (index + 1 >= lines.length) return null
  const headerLine = lines[index]
  const separatorLine = lines[index + 1]
  if (!hasUnescapedPipe(headerLine) || !hasUnescapedPipe(separatorLine)) return null
  const header = splitTableRow(headerLine)
  const separator = splitTableRow(separatorLine)
  if (!header || !separator || header.length === 0 || separator.length !== header.length) {
    return null
  }
  const align: TableAlign[] = []
  for (const raw of separator) {
    const cell = raw.trim()
    if (!/^:?-+:?$/.test(cell)) return null
    const left = cell.startsWith(':')
    const right = cell.endsWith(':')
    align.push(left && right ? 'center' : left ? 'left' : right ? 'right' : null)
  }
  return { header, align, next: index + 2 }
}

interface ListMarker {
  ordered: boolean
  indent: number
  start: number
  content: string
}

function leadingIndentOf(line: string): number {
  let indent = 0
  for (let i = 0; i < line.length; i += 1) {
    const ch = line[i]
    if (ch === ' ') indent += 1
    else if (ch === '\t') indent += 2
    else break
  }
  return indent
}

function stripIndent(line: string, amount: number): string {
  let removed = 0
  let index = 0
  while (index < line.length && removed < amount) {
    const ch = line[index]
    if (ch === ' ') {
      removed += 1
      index += 1
    } else if (ch === '\t') {
      removed += 2
      index += 1
      if (removed > amount) {
        return ' '.repeat(removed - amount) + line.slice(index)
      }
    } else {
      break
    }
  }
  return line.slice(index)
}

function matchListMarker(line: string): ListMarker | null {
  let index = 0
  let indent = 0
  while (index < line.length) {
    const ch = line[index]
    if (ch === ' ') {
      indent += 1
      index += 1
    } else if (ch === '\t') {
      indent += 2
      index += 1
    } else {
      break
    }
  }
  const rest = line.slice(index)
  const unordered = /^([-*+])(?:[ \t]+(.*))?$/.exec(rest)
  if (unordered) {
    return { ordered: false, indent, start: 1, content: unordered[2] ?? '' }
  }
  const ordered = /^(\d{1,9})([.)])(?:[ \t]+(.*))?$/.exec(rest)
  if (ordered) {
    return {
      ordered: true,
      indent,
      start: Number.parseInt(ordered[1], 10),
      content: ordered[3] ?? '',
    }
  }
  return null
}

function parseList(
  lines: string[],
  startIndex: number,
): { block: Extract<MarkdownBlock, { kind: 'list' }>; next: number } | null {
  const firstMarker = matchListMarker(lines[startIndex])
  if (!firstMarker || firstMarker.indent > 3) return null
  const baseIndent = firstMarker.indent
  const ordered = firstMarker.ordered
  const start = ordered ? firstMarker.start : 1
  const items: ListItem[] = []
  let i = startIndex

  while (i < lines.length) {
    const line = lines[i]
    if (RULE_RE.test(line)) break
    const marker = matchListMarker(line)
    if (!marker || marker.ordered !== ordered || marker.indent !== baseIndent) break

    let text = marker.content
    let checked: boolean | null = null
    const task = /^\[([ xX])\](?:[ \t]+(.*)|[ \t]*)$/.exec(text)
    if (task) {
      checked = task[1].toLowerCase() === 'x'
      text = task[2] ?? ''
    }

    i += 1
    const continuation: string[] = []
    while (i < lines.length) {
      const nextLine = lines[i]
      if (!nextLine.trim()) {
        let lookahead = i + 1
        while (lookahead < lines.length && !lines[lookahead].trim()) lookahead += 1
        if (lookahead >= lines.length) break
        const nextIndent = leadingIndentOf(lines[lookahead])
        if (nextIndent > baseIndent) {
          for (let blank = i; blank < lookahead; blank += 1) continuation.push('')
          i = lookahead
          continue
        }
        const sibling = matchListMarker(lines[lookahead])
        if (sibling && sibling.ordered === ordered && sibling.indent === baseIndent) {
          // Loose list: blank lines between sibling items keep the same list.
          i = lookahead
        }
        break
      }
      if (leadingIndentOf(nextLine) > baseIndent && !RULE_RE.test(nextLine)) {
        continuation.push(nextLine)
        i += 1
        continue
      }
      break
    }

    let children: MarkdownBlock[] = []
    if (continuation.length > 0) {
      const nonBlank = continuation.filter((entry) => entry.trim().length > 0)
      const minIndent =
        nonBlank.length > 0 ? Math.min(...nonBlank.map(leadingIndentOf)) : 0
      const dedented = continuation
        .map((entry) => (entry.trim() ? stripIndent(entry, minIndent) : ''))
        .join('\n')
      children = parseMarkdownBlocks(dedented)
    }

    items.push({ inlines: parseInlineTokens(text.trim()), checked, children })
  }

  if (items.length === 0) return null
  return { block: { kind: 'list', ordered, start, items }, next: i }
}

export function parseMarkdownBlocks(input: string): MarkdownBlock[] {
  const blocks: MarkdownBlock[] = []
  if (!input) return blocks
  const lines = input.replace(/\r\n?/g, '\n').split('\n')
  let i = 0

  while (i < lines.length) {
    const line = lines[i]

    if (!line.trim()) {
      i += 1
      continue
    }

    if (RULE_RE.test(line)) {
      blocks.push({ kind: 'rule' })
      i += 1
      continue
    }

    const heading = matchHeading(line)
    if (heading) {
      blocks.push({
        kind: 'heading',
        level: heading.level,
        inlines: parseInlineTokens(heading.text),
      })
      i += 1
      continue
    }

    if (matchBlockquoteLine(line) !== null) {
      const quotedLines: string[] = []
      while (i < lines.length) {
        const quoted = matchBlockquoteLine(lines[i])
        if (quoted === null) break
        quotedLines.push(quoted)
        i += 1
      }
      const quotedBlocks = parseMarkdownBlocks(quotedLines.join('\n'))
      if (quotedBlocks.length > 0) {
        blocks.push({ kind: 'blockquote', blocks: quotedBlocks })
      }
      continue
    }

    const tableStart = parseTableStart(lines, i)
    if (tableStart) {
      const header = tableStart.header.map((cell) => parseInlineTokens(cell))
      const rows: InlineToken[][][] = []
      i = tableStart.next
      while (i < lines.length) {
        const rowLine = lines[i]
        if (!rowLine.trim() || !hasUnescapedPipe(rowLine)) break
        if (
          RULE_RE.test(rowLine) ||
          matchHeading(rowLine) !== null ||
          matchBlockquoteLine(rowLine) !== null
        ) {
          break
        }
        const marker = matchListMarker(rowLine)
        if (marker && marker.indent <= 3) break
        const cells = splitTableRow(rowLine)
        if (!cells) break
        rows.push(
          tableStart.header.map((_, column) => parseInlineTokens(cells[column] ?? '')),
        )
        i += 1
      }
      blocks.push({ kind: 'table', align: tableStart.align, header, rows })
      continue
    }

    const marker = matchListMarker(line)
    if (marker && marker.indent <= 3) {
      const parsedList = parseList(lines, i)
      if (parsedList) {
        blocks.push(parsedList.block)
        i = parsedList.next
        continue
      }
    }

    const paragraphLines: string[] = [line]
    i += 1
    while (i < lines.length) {
      const nextLine = lines[i]
      if (!nextLine.trim()) break
      if (RULE_RE.test(nextLine)) break
      if (matchHeading(nextLine) !== null) break
      if (matchBlockquoteLine(nextLine) !== null) break
      if (parseTableStart(lines, i) !== null) break
      const nextMarker = matchListMarker(nextLine)
      if (nextMarker && nextMarker.indent <= 3) break
      paragraphLines.push(nextLine)
      i += 1
    }
    blocks.push({ kind: 'paragraph', inlines: parseInlineTokens(paragraphLines.join('\n')) })
  }

  return blocks
}

/**
 * Complete document parse: fenced code blocks plus Markdown blocks/inline
 * tokens. Code fences stay literal (no Markdown parsing inside them) and code
 * nodes expose collapse metadata for long blocks.
 */
export function parseRichTextDocument(input: string): RichTextNode[] {
  const nodes: RichTextNode[] = []
  for (const block of parseRichTextBlocks(input)) {
    if (block.kind === 'text') {
      nodes.push(...parseMarkdownBlocks(block.text))
    } else {
      nodes.push({
        kind: 'code',
        lang: block.lang,
        code: block.code,
        collapsible: shouldCollapseCode(block.code),
      })
    }
  }
  return nodes
}
