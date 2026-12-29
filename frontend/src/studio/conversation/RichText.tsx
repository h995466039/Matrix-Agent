import {
  Fragment,
  memo,
  useId,
  useMemo,
  useState,
  type CSSProperties,
  type ReactNode,
} from 'react'
import CopyButton from './CopyButton'
import {
  inlinePlainText,
  parseRichTextDocument,
  type InlineToken,
  type RichTextCodeBlock,
  type RichTextNode,
  type TableAlign,
} from './richTextModel'
import './richText.css'

function renderInlines(tokens: InlineToken[], keyPrefix: string): ReactNode[] {
  return tokens.map((token, index) => {
    const key = `${keyPrefix}-${index}`
    switch (token.kind) {
      case 'text':
        return <Fragment key={key}>{token.text}</Fragment>
      case 'code':
        return (
          <code className="conv-inline-code" key={key}>
            {token.code}
          </code>
        )
      case 'strong':
        return (
          <strong className="conv-md-strong" key={key}>
            {renderInlines(token.children, key)}
          </strong>
        )
      case 'em':
        return (
          <em className="conv-md-em" key={key}>
            {renderInlines(token.children, key)}
          </em>
        )
      case 'del':
        return (
          <del className="conv-md-del" key={key}>
            {renderInlines(token.children, key)}
          </del>
        )
      case 'link': {
        const label = inlinePlainText(token.children).trim() || token.href
        return (
          <a
            className="conv-md-link"
            key={key}
            href={token.href}
            target="_blank"
            rel="noopener noreferrer"
            title={token.href}
            aria-label={`${label}（在新标签页打开）`}
          >
            {renderInlines(token.children, key)}
          </a>
        )
      }
    }
  })
}

function alignStyle(align: TableAlign | undefined): CSSProperties | undefined {
  return align ? { textAlign: align } : undefined
}

const CODE_PREVIEW_LINES = 5

function CodeBlockView({
  block,
  trailing,
}: {
  block: RichTextCodeBlock
  trailing?: ReactNode
}) {
  const [expanded, setExpanded] = useState(false)
  const codeId = useId()
  const languageLabel = block.lang || '代码'
  const lineCount = useMemo(() => block.collapsible ? block.code.split('\n').length : 0, [block])
  const remaining = lineCount - CODE_PREVIEW_LINES
  const collapsed = remaining > 0 && !expanded

  return (
    <div
      className="conv-code-wrap"
      data-code-lang={block.lang || undefined}
      data-collapsible={remaining > 0 ? 'true' : undefined}
      data-collapsed={collapsed ? 'true' : undefined}
    >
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
      <div className={`conv-code-body${collapsed ? ' is-collapsed' : ''}`}>
        <pre
          id={codeId}
          className="conv-code-block"
          tabIndex={0}
          aria-label={block.lang ? `${languageLabel} 代码块` : '代码块'}
        >
          <code style={collapsed ? { maxHeight: `${CODE_PREVIEW_LINES}lh` } : undefined}>{block.code}</code>
        </pre>
      </div>
      {remaining > 0 ? (
        <button
          type="button"
          className="conv-code-toggle"
          aria-expanded={expanded}
          aria-controls={codeId}
          data-action="toggle-code"
          title={expanded ? '收起代码块' : '展开全部代码'}
          onClick={() => setExpanded((value) => !value)}
        >
          {expanded ? '收起代码' : `展开其余 ${remaining} 行代码`}
        </button>
      ) : null}
      {trailing ? <span className="conv-rt-tail">{trailing}</span> : null}
    </div>
  )
}

function renderNode(node: RichTextNode, key: string, trailing?: ReactNode): ReactNode {
  switch (node.kind) {
    case 'code':
      return <CodeBlockView key={key} block={node} trailing={trailing} />

    case 'paragraph':
      return (
        <p className="conv-rt-text conv-md-p" key={key}>
          {renderInlines(node.inlines, `${key}-p`)}
          {trailing}
        </p>
      )

    case 'heading': {
      const content = (
        <>
          {renderInlines(node.inlines, `${key}-h`)}
          {trailing}
        </>
      )
      if (node.level === 1) {
        return (
          <h1 className="conv-md-heading conv-md-h1" key={key}>
            {content}
          </h1>
        )
      }
      if (node.level === 2) {
        return (
          <h2 className="conv-md-heading conv-md-h2" key={key}>
            {content}
          </h2>
        )
      }
      if (node.level === 3) {
        return (
          <h3 className="conv-md-heading conv-md-h3" key={key}>
            {content}
          </h3>
        )
      }
      return (
        <h4 className="conv-md-heading conv-md-h4" key={key}>
          {content}
        </h4>
      )
    }

    case 'list': {
      const hasTasks = node.items.some((item) => item.checked !== null)
      const className = [
        'conv-md-list',
        node.ordered ? 'conv-md-list--ordered' : 'conv-md-list--unordered',
        hasTasks ? 'conv-md-list--tasks' : null,
      ]
        .filter(Boolean)
        .join(' ')

      const items = node.items.map((item, itemIndex) => {
        const itemKey = `${key}-item${itemIndex}`
        const isLastItem = itemIndex === node.items.length - 1
        const itemTrailing = isLastItem ? trailing : undefined
        const childNodes =
          item.children.length > 0
            ? renderNodes(item.children, `${itemKey}-child`, itemTrailing)
            : []
        const inlineTrailing = childNodes.length > 0 ? undefined : itemTrailing

        return (
          <li className="conv-md-li" key={itemKey}>
            {item.checked !== null ? (
              <input
                type="checkbox"
                className="conv-md-check"
                checked={item.checked}
                readOnly
                tabIndex={-1}
                aria-label={item.checked ? '已完成' : '未完成'}
              />
            ) : null}
            <span className="conv-md-li-body">
              {renderInlines(item.inlines, `${itemKey}-inline`)}
              {inlineTrailing}
            </span>
            {childNodes}
          </li>
        )
      })

      if (node.ordered) {
        return (
          <ol
            className={className}
            key={key}
            start={node.start !== 1 ? node.start : undefined}
          >
            {items}
          </ol>
        )
      }
      return (
        <ul className={className} key={key}>
          {items}
        </ul>
      )
    }

    case 'blockquote': {
      const childNodes = renderNodes(node.blocks, `${key}-quote`, trailing)
      return (
        <blockquote className="conv-md-quote" key={key}>
          {childNodes.length > 0
            ? childNodes
            : trailing
              ? <span className="conv-rt-tail">{trailing}</span>
              : null}
        </blockquote>
      )
    }

    case 'table': {
      const columnCount = node.header.length
      const rowCount = node.rows.length
      const label = `表格：${columnCount} 列${rowCount > 0 ? `，${rowCount} 行` : ''}（可横向滚动）`
      const headerTrailing =
        trailing && rowCount === 0 && columnCount > 0 ? trailing : undefined

      return (
        <div
          className="conv-table-wrap"
          key={key}
          tabIndex={0}
          role="region"
          aria-label={label}
        >
          <table className="conv-md-table">
            <thead>
              <tr>
                {node.header.map((cell, column) => (
                  <th
                    key={`${key}-h${column}`}
                    scope="col"
                    style={alignStyle(node.align[column])}
                  >
                    {renderInlines(cell, `${key}-h${column}`)}
                    {headerTrailing && column === columnCount - 1 ? headerTrailing : null}
                  </th>
                ))}
              </tr>
            </thead>
            {rowCount > 0 ? (
              <tbody>
                {node.rows.map((row, rowIndex) => (
                  <tr key={`${key}-r${rowIndex}`}>
                    {row.map((cell, column) => (
                      <td
                        key={`${key}-r${rowIndex}c${column}`}
                        style={alignStyle(node.align[column])}
                      >
                        {renderInlines(cell, `${key}-r${rowIndex}c${column}`)}
                        {trailing &&
                        rowIndex === rowCount - 1 &&
                        column === row.length - 1
                          ? trailing
                          : null}
                      </td>
                    ))}
                  </tr>
                ))}
              </tbody>
            ) : null}
          </table>
          {trailing && columnCount === 0 ? (
            <span className="conv-rt-tail">{trailing}</span>
          ) : null}
        </div>
      )
    }

    case 'rule':
      return (
        <Fragment key={key}>
          <hr className="conv-md-rule" />
          {trailing ? <span className="conv-rt-tail">{trailing}</span> : null}
        </Fragment>
      )
  }
}

function renderNodes(
  nodes: RichTextNode[],
  keyPrefix: string,
  trailing?: ReactNode,
): ReactNode[] {
  const lastIndex = nodes.length - 1
  return nodes.map((node, index) =>
    renderNode(node, `${keyPrefix}-n${index}`, index === lastIndex ? trailing : undefined),
  )
}

export interface RichTextProps {
  text: string
  className?: string
  trailing?: ReactNode
}

function RichTextImpl({ text, className, trailing }: RichTextProps) {
  const nodes = useMemo(() => parseRichTextDocument(text), [text])
  return (
    <div className={`conv-rt${className ? ` ${className}` : ''}`}>
      {nodes.length > 0
        ? renderNodes(nodes, 'rt', trailing)
        : trailing
          ? <div className="conv-rt-text">{trailing}</div>
          : null}
    </div>
  )
}

const RichText = memo(RichTextImpl)
export default RichText
