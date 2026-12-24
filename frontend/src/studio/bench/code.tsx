import { memo, useCallback, useEffect, useRef, useState, type ReactNode } from 'react'
import { useStudioActions, useStudioStore } from '../store'

const KEYWORDS = new Set([
  'import',
  'export',
  'from',
  'const',
  'let',
  'var',
  'function',
  'async',
  'await',
  'return',
  'if',
  'else',
  'for',
  'while',
  'switch',
  'case',
  'break',
  'continue',
  'new',
  'class',
  'extends',
  'interface',
  'type',
  'enum',
  'public',
  'private',
  'protected',
  'readonly',
  'static',
  'try',
  'catch',
  'finally',
  'throw',
  'typeof',
  'instanceof',
  'in',
  'of',
  'as',
  'default',
  'void',
  'null',
  'undefined',
  'true',
  'false',
])

const TOKEN_PATTERN =
  /("(?:[^"\\]|\\.)*"|'(?:[^'\\]|\\.)*'|`(?:[^`\\]|\\.)*`|\/\/.*$|\/\*.*?\*\/|\b\d+(?:\.\d+)?\b|[A-Za-z_$][\w$]*)/g

function tokenKind(token: string, line: string): string {
  if (token.startsWith('//') || token.startsWith('/*')) return 'comment'
  if (/^["'`]/.test(token)) return 'string'
  if (/^\d/.test(token)) return 'number'
  if (KEYWORDS.has(token)) return 'keyword'
  if (/^[A-Z]/.test(token)) return 'type'
  if (line.includes(`${token}(`) || line.includes(`${token} (`)) return 'fn'
  if (line.includes(`${token}:`) || line.includes(`${token} :`)) return 'field'
  return ''
}

/** Lightweight syntax colouring for real source and Diff rows (no external highlighter). */
export const SyntaxText = memo(function SyntaxText({ text }: { text: string }) {
  if (!text) return <> </>
  const nodes: ReactNode[] = []
  let cursor = 0
  let index = 0
  TOKEN_PATTERN.lastIndex = 0
  let match: RegExpExecArray | null
  while ((match = TOKEN_PATTERN.exec(text)) !== null) {
    if (match.index > cursor) nodes.push(text.slice(cursor, match.index))
    const token = match[0]
    const kind = tokenKind(token, text)
    nodes.push(
      kind ? (
        <span key={`tok-${index++}`} className={`tok-${kind}`}>
          {token}
        </span>
      ) : (
        token
      ),
    )
    cursor = match.index + token.length
    if (TOKEN_PATTERN.lastIndex === match.index) TOKEN_PATTERN.lastIndex++
  }
  if (cursor < text.length) nodes.push(text.slice(cursor))
  return <>{nodes}</>
})

export interface LineSelection {
  first: number
  last: number
}

export function useLineSelection(resetKey: unknown) {
  const [selection, setSelection] = useState<LineSelection | null>(null)
  const anchorRef = useRef<number | null>(null)

  useEffect(() => {
    setSelection(null)
    anchorRef.current = null
  }, [resetKey])

  const clear = useCallback(() => {
    setSelection(null)
    anchorRef.current = null
  }, [])

  const select = useCallback((index: number, extend: boolean) => {
    if (extend && anchorRef.current !== null) {
      const first = Math.min(anchorRef.current, index)
      const last = Math.max(anchorRef.current, index)
      setSelection({ first, last })
      return
    }
    anchorRef.current = index
    setSelection({ first: index, last: index })
  }, [])

  const isSelected = useCallback(
    (index: number) => !!selection && index >= selection.first && index <= selection.last,
    [selection],
  )

  return { selection, select, clear, isSelected }
}

export function selectionRangeLabel(
  selection: LineSelection | null,
  lineNumbers: Array<number | string>,
): string {
  if (!selection) return ''
  const first = lineNumbers[selection.first] ?? selection.first + 1
  const last = lineNumbers[selection.last] ?? selection.last + 1
  return first === last ? `L${first}` : `L${first}–${last}`
}

export function buildCodeQuote(
  path: string,
  selected: Array<{ line: number | string; text: string }>,
  label = '代码',
): string {
  if (selected.length === 0) return ''
  const first = selected[0].line
  const last = selected[selected.length - 1].line
  const range = first === last ? `L${first}` : `L${first}–${last}`
  return `> [${label}] ${path} · ${range}\n\`\`\`\n${selected.map((entry) => entry.text).join('\n')}\n\`\`\``
}

/** Appends a quoted code excerpt to the active conversation draft. */
export function useQuoteToDraft(conversationId: string | null) {
  const actions = useStudioActions()
  const store = useStudioStore()
  return useCallback(
    (quote: string, path: string) => {
      if (!conversationId || !quote.trim()) return
      const currentBody = store.getState().drafts[conversationId]?.body ?? ''
      const trimmed = currentBody.replace(/\s+$/, '')
      actions.updateDraft(conversationId, { body: trimmed ? `${trimmed}\n\n${quote}` : quote })
      actions.showToast('已引用到草稿', path, 'ok')
    },
    [actions, store, conversationId],
  )
}
