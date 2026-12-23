import { memo, useMemo, type ReactNode } from 'react'

type Block =
  | { kind: 'text'; text: string }
  | { kind: 'code'; lang: string; code: string }

function parseBlocks(text: string): Block[] {
  const blocks: Block[] = []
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
    let lang = ''
    let bodyStart = start + 3
    const newline = text.indexOf('\n', start + 3)
    if (newline !== -1) {
      const firstLine = text.slice(start + 3, newline).trim()
      if (firstLine && !firstLine.includes('`')) {
        lang = firstLine.slice(0, 24)
        bodyStart = newline + 1
      }
    }
    const close = text.indexOf('```', bodyStart)
    const end = close === -1 ? text.length : close
    blocks.push({
      kind: 'code',
      lang,
      code: text.slice(bodyStart, end).replace(/\n$/, ''),
    })
    cursor = close === -1 ? text.length : close + 3
    if (text[cursor] === '\n') cursor += 1
  }
  return blocks
}

function renderInline(text: string, keyPrefix: string): ReactNode[] {
  const parts = text.split(/(`[^`\n]+`)/g)
  const nodes: ReactNode[] = []
  parts.forEach((part, index) => {
    if (!part) return
    if (part.length > 2 && part.startsWith('`') && part.endsWith('`')) {
      nodes.push(
        <code className="conv-inline-code" key={`${keyPrefix}-${index}`}>
          {part.slice(1, -1)}
        </code>,
      )
    } else {
      nodes.push(part)
    }
  })
  return nodes
}

export interface RichTextProps {
  text: string
  className?: string
  trailing?: ReactNode
}

function RichTextImpl({ text, className, trailing }: RichTextProps) {
  const blocks = useMemo(() => parseBlocks(text), [text])
  const lastIndex = blocks.length - 1
  return (
    <div className={`conv-rt${className ? ` ${className}` : ''}`}>
      {blocks.map((block, index) => {
        const isLast = index === lastIndex
        if (block.kind === 'code') {
          return (
            <div className="conv-code-wrap" key={`code-${index}`}>
              {block.lang ? <span className="conv-code-lang">{block.lang}</span> : null}
              <pre className="conv-code-block">
                <code>{block.code}</code>
              </pre>
              {isLast && trailing ? <span className="conv-rt-tail">{trailing}</span> : null}
            </div>
          )
        }
        if (!block.text) return null
        return (
          <div className="conv-rt-text" key={`text-${index}`}>
            {renderInline(block.text, `t-${index}`)}
            {isLast && trailing ? trailing : null}
          </div>
        )
      })}
      {blocks.length === 0 && trailing ? <div className="conv-rt-text">{trailing}</div> : null}
    </div>
  )
}

const RichText = memo(RichTextImpl)
export default RichText
