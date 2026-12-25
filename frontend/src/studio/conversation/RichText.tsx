import { memo, useMemo, type ReactNode } from 'react'
import CopyButton from './CopyButton'
import { parseRichTextBlocks } from './richTextModel'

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
  const blocks = useMemo(() => parseRichTextBlocks(text), [text])
  const lastIndex = blocks.length - 1
  return (
    <div className={`conv-rt${className ? ` ${className}` : ''}`}>
      {blocks.map((block, index) => {
        const isLast = index === lastIndex
        if (block.kind === 'code') {
          const languageLabel = block.lang || '代码'
          return (
            <div className="conv-code-wrap" key={`code-${index}`} data-code-lang={block.lang || undefined}>
              <div className="conv-code-head">
                <span className="conv-code-lang" title={languageLabel}>
                  {languageLabel}
                </span>
                <CopyButton
                  text={block.code}
                  label="复制代码"
                  copiedLabel="已复制"
                  failedLabel="复制失败"
                  title={`复制代码${block.lang ? `（${block.lang}）` : ''}`}
                  ariaLabel={`复制代码${block.lang ? `：${block.lang}` : ''}`}
                  className="conv-code-copy"
                  iconSize={12}
                  disabled={!block.code}
                  announce
                  dataAction="copy-code"
                />
              </div>
              <pre
                className="conv-code-block"
                tabIndex={0}
                aria-label={`${languageLabel}代码块`}
              >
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
