/* Dependency-free, safe Markdown preview model for the Studio IDE.
 *
 * Raw HTML is never interpreted or injected: it stays literal text in the AST
 * and is escaped by React when rendered. Links are restricted to http(s) and
 * mailto URLs; anything else (javascript:, data:, relative paths, ...) is
 * rejected and falls back to plain text. The preview renderer never uses
 * innerHTML / dangerouslySetInnerHTML.
 */

export type MarkdownAlign = 'left' | 'center' | 'right' | null

export interface MarkdownListItem {
  checked: boolean | null
  blocks: MarkdownBlock[]
}

export type MarkdownBlock =
  | { kind: 'heading'; level: 1 | 2 | 3 | 4 | 5 | 6; inlines: MarkdownInline[] }
  | { kind: 'paragraph'; inlines: MarkdownInline[] }
  | { kind: 'code'; language: string; code: string }
  | { kind: 'blockquote'; blocks: MarkdownBlock[] }
  | { kind: 'list'; ordered: boolean; start: number; items: MarkdownListItem[] }
  | {
      kind: 'table'
      align: MarkdownAlign[]
      header: MarkdownInline[][]
      rows: MarkdownInline[][][]
    }
  | { kind: 'hr' }

export type MarkdownInline =
  | { kind: 'text'; text: string }
  | { kind: 'strong'; children: MarkdownInline[] }
  | { kind: 'emphasis'; children: MarkdownInline[] }
  | { kind: 'strike'; children: MarkdownInline[] }
  | { kind: 'code'; text: string }
  | { kind: 'link'; href: string; children: MarkdownInline[] }
  | { kind: 'break' }

const MAX_BLOCK_DEPTH = 12
const MAX_INLINE_DEPTH = 8
const MAX_LINK_LABEL = 600

function extensionOf(filePath: string): string {
  const base = filePath.slice(filePath.lastIndexOf('/') + 1).toLowerCase()
  const dot = base.lastIndexOf('.')
  return dot >= 0 ? base.slice(dot + 1) : ''
}

export function isMarkdownPath(filePath: string): boolean {
  const ext = extensionOf(filePath)
  return ext === 'md' || ext === 'mdx'
}

/** Escapes HTML special characters for plain text fallbacks and tests. */
export function escapeHtml(text: string): string {
  return text
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;')
}

function hasUnsafeUrlChar(value: string): boolean {
  for (let index = 0; index < value.length; index += 1) {
    const code = value.charCodeAt(index)
    if (code <= 0x20 || code === 0x7f) return true
  }
  return /[<>"'`]/.test(value)
}

/** Only http(s) and mailto URLs survive; everything else returns null. */
export function safeMarkdownUrl(raw: string): string | null {
  let candidate = raw.trim()
  if (candidate.startsWith('<') && candidate.endsWith('>')) {
    candidate = candidate.slice(1, -1).trim()
  }
  if (!candidate) return null
  if (hasUnsafeUrlChar(candidate)) return null
  const lower = candidate.toLowerCase()
  if (lower.startsWith('mailto:')) {
    const target = candidate.slice('mailto:'.length)
    const address = target.split('?')[0] ?? ''
    if (!address) return null
    return candidate
  }
  if (!lower.startsWith('http://') && !lower.startsWith('https://')) return null
  try {
    const parsed = new URL(candidate)
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return null
    if (!parsed.hostname) return null
    return candidate
  } catch {
    return null
  }
}

function pushText(nodes: MarkdownInline[], text: string): void {
  if (!text) return
  const last = nodes[nodes.length - 1]
  if (last && last.kind === 'text') {
    nodes[nodes.length - 1] = { kind: 'text', text: last.text + text }
  } else {
    nodes.push({ kind: 'text', text })
  }
}

const INLINE_ESCAPABLE = new Set('\\`*_{}[]()#+-.!~|<>'.split(''))

function findClosingDelimiter(input: string, delimiter: string, from: number): number {
  let index = input.indexOf(delimiter, from)
  while (index !== -1) {
    if (delimiter.length === 1) {
      const prev = input[index - 1]
      const next = input[index + 1]
      if (prev === delimiter || next === delimiter) {
        index = input.indexOf(delimiter, index + 1)
        continue
      }
    }
    return index
  }
  return -1
}

interface ParsedLinkAt {
  label: string
  destination: string
  end: number
}

function findClosingBracket(input: string, openIndex: number): number {
  let depth = 0
  const limit = Math.min(input.length, openIndex + MAX_LINK_LABEL)
  for (let index = openIndex; index < limit; index += 1) {
    const ch = input[index]
    if (ch === '\\') {
      index += 1
      continue
    }
    if (ch === '[') depth += 1
    else if (ch === ']') {
      depth -= 1
      if (depth === 0) return index
    }
  }
  return -1
}

function findClosingParen(input: string, openIndex: number): number {
  let depth = 0
  const limit = Math.min(input.length, openIndex + MAX_LINK_LABEL + 400)
  for (let index = openIndex; index < limit; index += 1) {
    const ch = input[index]
    if (ch === '\\') {
      index += 1
      continue
    }
    if (ch === '(') depth += 1
    else if (ch === ')') {
      depth -= 1
      if (depth === 0) return index
    }
  }
  return -1
}

function parseLinkAt(input: string, openIndex: number): ParsedLinkAt | null {
  if (input[openIndex] !== '[') return null
  const closeLabel = findClosingBracket(input, openIndex)
  if (closeLabel === -1 || input[closeLabel + 1] !== '(') return null
  const closeParen = findClosingParen(input, closeLabel + 1)
  if (closeParen === -1) return null
  const rawDestination = input.slice(closeLabel + 2, closeParen).trim()
  if (!rawDestination) return null
  let destination = rawDestination
  if (destination.startsWith('<')) {
    const close = destination.indexOf('>')
    if (close === -1) return null
    destination = destination.slice(1, close)
  } else {
    const whitespace = destination.search(/\s/)
    if (whitespace !== -1) destination = destination.slice(0, whitespace)
  }
  return {
    label: input.slice(openIndex + 1, closeLabel),
    destination,
    end: closeParen + 1,
  }
}

function parseInline(input: string, depth = 0): MarkdownInline[] {
  if (depth > MAX_INLINE_DEPTH) return [{ kind: 'text', text: input }]
  const nodes: MarkdownInline[] = []
  let buffer = ''
  let i = 0
  const flush = () => {
    if (buffer) {
      pushText(nodes, buffer)
      buffer = ''
    }
  }
  while (i < input.length) {
    const ch = input[i]
    if (ch === '\\' && i + 1 < input.length) {
      const next = input[i + 1]
      if (next === '\n') {
        flush()
        nodes.push({ kind: 'break' })
        i += 2
        continue
      }
      if (INLINE_ESCAPABLE.has(next)) {
        buffer += next
        i += 2
        continue
      }
    }
    if (ch === '\n') {
      if (buffer.endsWith('  ')) {
        buffer = buffer.replace(/[ \t]+$/, '')
        flush()
        nodes.push({ kind: 'break' })
      } else {
        buffer = buffer.replace(/[ \t]+$/, '') + ' '
      }
      i += 1
      continue
    }
    if (ch === '`') {
      let run = 1
      while (input[i + run] === '`') run += 1
      const fence = '`'.repeat(run)
      const close = input.indexOf(fence, i + run)
      if (close !== -1) {
        flush()
        let code = input.slice(i + run, close).replace(/\n/g, ' ')
        if (code.startsWith(' ') && code.endsWith(' ') && code.trim()) {
          code = code.slice(1, -1)
        }
        nodes.push({ kind: 'code', text: code })
        i = close + run
        continue
      }
      buffer += fence
      i += run
      continue
    }
    if (ch === '!' && input[i + 1] === '[') {
      // Never auto-load remote images in preview; keep the Markdown literal.
      const image = parseLinkAt(input, i + 1)
      if (image) {
        buffer += input.slice(i, image.end)
        i = image.end
        continue
      }
    }
    if (ch === '[') {
      const link = parseLinkAt(input, i)
      if (link) {
        const href = safeMarkdownUrl(link.destination)
        if (href) {
          flush()
          nodes.push({ kind: 'link', href, children: parseInline(link.label, depth + 1) })
        } else {
          const labelNodes = parseInline(link.label, depth + 1)
          for (const node of labelNodes) {
            if (node.kind === 'text') pushText(nodes, node.text)
            else nodes.push(node)
          }
        }
        i = link.end
        continue
      }
    }
    if (ch === '<') {
      const match = /^<((?:https?:\/\/|mailto:)[^\s<>]+)>/i.exec(input.slice(i))
      if (match) {
        const href = safeMarkdownUrl(match[1])
        if (href) {
          flush()
          nodes.push({
            kind: 'link',
            href,
            children: [{ kind: 'text', text: match[1] }],
          })
          i += match[0].length
          continue
        }
      }
    }
    if (ch === '~' && input[i + 1] === '~') {
      const close = input.indexOf('~~', i + 2)
      if (close > i + 2) {
        const inner = input.slice(i + 2, close)
        if (inner.trim()) {
          flush()
          nodes.push({ kind: 'strike', children: parseInline(inner, depth + 1) })
          i = close + 2
          continue
        }
      }
    }
    if (ch === '*' || ch === '_') {
      const isUnderscore = ch === '_'
      const prev = input[i - 1] ?? ''
      const next = input[i + 1] ?? ''
      const canOpen = !isUnderscore || !/[A-Za-z0-9]/.test(prev)
      if (canOpen && next && !/\s/.test(next)) {
        const double = next === ch
        const delim = double ? ch + ch : ch
        if (!double || Boolean(input[i + 2])) {
          const close = findClosingDelimiter(input, delim, i + delim.length)
          if (close > i + delim.length) {
            const inner = input.slice(i + delim.length, close)
            const lastChar = inner[inner.length - 1] ?? ''
            const after = input[close + delim.length] ?? ''
            const closesWord = !isUnderscore || !/[A-Za-z0-9]/.test(after)
            if (inner.trim() && !/\s/.test(lastChar) && closesWord) {
              flush()
              nodes.push({
                kind: double ? 'strong' : 'emphasis',
                children: parseInline(inner, depth + 1),
              })
              i = close + delim.length
              continue
            }
          }
        }
      }
    }
    buffer += ch
    i += 1
  }
  flush()
  return nodes
}

function normalizeLines(text: string): string[] {
  return text.replace(/\r\n?/g, '\n').split('\n')
}

function indentWidth(prefix: string): number {
  let width = 0
  for (const ch of prefix) width += ch === '\t' ? 4 : 1
  return width
}

function leadingIndent(line: string): number {
  let width = 0
  for (const ch of line) {
    if (ch === ' ') width += 1
    else if (ch === '\t') width += 4
    else break
  }
  return width
}

function stripIndent(line: string, width: number): string {
  let removed = 0
  let index = 0
  while (index < line.length && removed < width) {
    const ch = line[index]
    if (ch === ' ') {
      removed += 1
      index += 1
    } else if (ch === '\t') {
      removed += 4
      index += 1
    } else {
      break
    }
  }
  return line.slice(index)
}

function normalizeLanguage(raw: string): string {
  return raw
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9_+#.-]/g, '')
    .slice(0, 24)
}

function isClosingFence(line: string, marker: string, minLength: number): boolean {
  const match = /^ {0,3}(`{3,}|~{3,})[ \t]*$/.exec(line)
  if (!match) return false
  return match[1][0] === marker && match[1].length >= minLength
}

function splitTableRow(line: string): string[] {
  let text = line.trim()
  if (text.startsWith('|')) text = text.slice(1)
  if (text.endsWith('|') && !text.endsWith('\\|')) text = text.slice(0, -1)
  const cells: string[] = []
  let current = ''
  for (let i = 0; i < text.length; i += 1) {
    const ch = text[i]
    if (ch === '\\' && text[i + 1] === '|') {
      current += '|'
      i += 1
      continue
    }
    if (ch === '|') {
      cells.push(current.trim())
      current = ''
      continue
    }
    current += ch
  }
  cells.push(current.trim())
  return cells
}

function parseTableDelimiter(line: string): MarkdownAlign[] | null {
  if (!line.includes('|')) return null
  const cells = splitTableRow(line)
  if (cells.length === 0) return null
  const align: MarkdownAlign[] = []
  for (const raw of cells) {
    const cell = raw.trim()
    if (!/^:?-{3,}:?$/.test(cell)) return null
    const left = cell.startsWith(':')
    const right = cell.endsWith(':')
    align.push(left && right ? 'center' : right ? 'right' : left ? 'left' : null)
  }
  return align
}

const FENCE_RE = /^ {0,3}(`{3,}|~{3,})(.*)$/
const HEADING_RE = /^ {0,3}(#{1,6})(?:[ \t]+(.*?))?[ \t]*$/
const HR_RE = /^ {0,3}(?:([-*_])(?:[ \t]*\1){2,})[ \t]*$/
const QUOTE_RE = /^ {0,3}> ?(.*)$/
const LIST_ITEM_RE = /^([ \t]*)([-+*]|\d{1,9}[.)])(?:[ \t]+(.*)|[ \t]*)$/
const TASK_RE = /^\[([ xX])\](?:[ \t]+(.*)|[ \t]*)$/

function tryParseTable(
  lines: string[],
  start: number,
): { block: MarkdownBlock; nextIndex: number } | null {
  const headerLine = lines[start]
  if (!headerLine.includes('|') || start + 1 >= lines.length) return null
  const align = parseTableDelimiter(lines[start + 1])
  if (!align) return null
  const headerCells = splitTableRow(headerLine)
  if (headerCells.length !== align.length) return null
  const rows: MarkdownInline[][][] = []
  let index = start + 2
  while (index < lines.length) {
    const line = lines[index]
    if (!line.trim() || !line.includes('|')) break
    if (
      FENCE_RE.test(line) ||
      HEADING_RE.test(line) ||
      HR_RE.test(line) ||
      QUOTE_RE.test(line)
    ) {
      break
    }
    const cells = splitTableRow(line)
    rows.push(align.map((_, column) => parseInline(cells[column] ?? '')))
    index += 1
  }
  return {
    block: {
      kind: 'table',
      align,
      header: headerCells.map((cell) => parseInline(cell)),
      rows,
    },
    nextIndex: index,
  }
}

function isBlockStart(lines: string[], index: number): boolean {
  const line = lines[index]
  if (!line) return false
  if (FENCE_RE.test(line) || HEADING_RE.test(line) || HR_RE.test(line) || QUOTE_RE.test(line)) {
    return true
  }
  if (LIST_ITEM_RE.test(line)) return true
  if (line.includes('|') && index + 1 < lines.length && parseTableDelimiter(lines[index + 1])) {
    return true
  }
  return false
}

function parseBlocks(lines: string[], depth: number): MarkdownBlock[] {
  if (depth > MAX_BLOCK_DEPTH) {
    return [{ kind: 'paragraph', inlines: parseInline(lines.join('\n')) }]
  }
  const blocks: MarkdownBlock[] = []
  let i = 0
  while (i < lines.length) {
    const line = lines[i]
    if (!line.trim()) {
      i += 1
      continue
    }
    const fence = FENCE_RE.exec(line)
    if (fence) {
      const marker = fence[1][0]
      const fenceLength = fence[1].length
      const info = fence[2].trim().split(/\s+/)[0] ?? ''
      const language = normalizeLanguage(info)
      const codeLines: string[] = []
      i += 1
      while (i < lines.length) {
        if (isClosingFence(lines[i], marker, fenceLength)) {
          i += 1
          break
        }
        codeLines.push(lines[i])
        i += 1
      }
      blocks.push({ kind: 'code', language, code: codeLines.join('\n') })
      continue
    }
    const heading = HEADING_RE.exec(line)
    if (heading) {
      const level = heading[1].length as 1 | 2 | 3 | 4 | 5 | 6
      const raw = (heading[2] ?? '').replace(/[ \t]+#+[ \t]*$/, '')
      blocks.push({ kind: 'heading', level, inlines: parseInline(raw) })
      i += 1
      continue
    }
    if (HR_RE.test(line)) {
      blocks.push({ kind: 'hr' })
      i += 1
      continue
    }
    const table = tryParseTable(lines, i)
    if (table) {
      blocks.push(table.block)
      i = table.nextIndex
      continue
    }
    if (QUOTE_RE.test(line)) {
      const quoteLines: string[] = []
      while (i < lines.length) {
        const match = QUOTE_RE.exec(lines[i])
        if (!match) break
        quoteLines.push(match[1])
        i += 1
      }
      blocks.push({ kind: 'blockquote', blocks: parseBlocks(quoteLines, depth + 1) })
      continue
    }
    const listMatch = LIST_ITEM_RE.exec(line)
    if (listMatch) {
      const marker = listMatch[2]
      const ordered = /^\d/.test(marker)
      const baseIndent = indentWidth(listMatch[1])
      const start = ordered ? Number.parseInt(marker, 10) : 1
      const items: MarkdownListItem[] = []
      let listEnded = false
      while (i < lines.length && !listEnded) {
        const itemMatch = LIST_ITEM_RE.exec(lines[i])
        if (!itemMatch) break
        const itemMarker = itemMatch[2]
        if (/^\d/.test(itemMarker) !== ordered) break
        if (indentWidth(itemMatch[1]) !== baseIndent) break
        const itemLines: string[] = [itemMatch[3] ?? '']
        i += 1
        while (i < lines.length) {
          const nextLine = lines[i]
          if (!nextLine.trim()) {
            let lookahead = i + 1
            while (lookahead < lines.length && !lines[lookahead].trim()) lookahead += 1
            if (lookahead >= lines.length) {
              i = lines.length
              listEnded = true
              break
            }
            const upcoming = lines[lookahead]
            const upcomingItem = LIST_ITEM_RE.exec(upcoming)
            const upcomingIsSameList =
              Boolean(upcomingItem) &&
              indentWidth(upcomingItem?.[1] ?? '') === baseIndent &&
              /^\d/.test(upcomingItem?.[2] ?? '') === ordered
            if (upcomingIsSameList) {
              i = lookahead
              break
            }
            if (leadingIndent(upcoming) > baseIndent) {
              itemLines.push('')
              i += 1
              continue
            }
            i = lookahead
            listEnded = true
            break
          }
          const nextMatch = LIST_ITEM_RE.exec(nextLine)
          const nextIndent = leadingIndent(nextLine)
          if (nextMatch && nextIndent <= baseIndent) break
          if (nextIndent > baseIndent) {
            itemLines.push(stripIndent(nextLine, baseIndent + 2))
            i += 1
            continue
          }
          if (isBlockStart(lines, i)) break
          itemLines.push(stripIndent(nextLine, baseIndent))
          i += 1
        }
        let checked: boolean | null = null
        const task = TASK_RE.exec(itemLines[0] ?? '')
        if (task) {
          checked = task[1].toLowerCase() === 'x'
          itemLines[0] = task[2] ?? ''
        }
        items.push({ checked, blocks: parseBlocks(itemLines, depth + 1) })
      }
      blocks.push({ kind: 'list', ordered, start, items })
      continue
    }
    const paragraphLines: string[] = [line]
    i += 1
    while (i < lines.length) {
      const nextLine = lines[i]
      if (!nextLine.trim()) break
      if (isBlockStart(lines, i)) break
      paragraphLines.push(nextLine)
      i += 1
    }
    blocks.push({ kind: 'paragraph', inlines: parseInline(paragraphLines.join('\n')) })
  }
  return blocks
}

export function parseMarkdown(text: string): MarkdownBlock[] {
  if (!text) return []
  return parseBlocks(normalizeLines(text), 0)
}
