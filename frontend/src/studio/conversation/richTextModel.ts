/**
 * Pure parser for the lightweight rich text renderer used in conversation
 * messages. Supports fenced code blocks (including untagged fences, CRLF input,
 * longer fences and unclosed fences) plus plain text segments. No runtime
 * imports so unit tests can load this file directly.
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
