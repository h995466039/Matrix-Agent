import assert from 'node:assert/strict'
import test from 'node:test'
import {
  escapeHtml,
  isMarkdownPath,
  parseMarkdown,
  safeMarkdownUrl,
} from '../src/studio/ide/markdownPreview.ts'
import {
  TABLE_MAX_COLUMNS,
  TABLE_MAX_ROWS,
  delimitedKindForPath,
  parseDelimited,
} from '../src/studio/ide/delimitedPreview.ts'

function inlineText(nodes) {
  return nodes
    .map((node) => {
      if (node.kind === 'text' || node.kind === 'code') return node.text
      if (node.kind === 'break') return '\n'
      return inlineText(node.children ?? [])
    })
    .join('')
}

function collectInlines(blocks) {
  const found = []
  const walk = (nodes) => {
    for (const node of nodes ?? []) {
      found.push(node)
      if (node.children) walk(node.children)
    }
  }
  for (const block of blocks) {
    if (block.kind === 'paragraph' || block.kind === 'heading') walk(block.inlines)
    else if (block.kind === 'blockquote') found.push(...collectInlines(block.blocks))
    else if (block.kind === 'list') {
      for (const item of block.items) found.push(...collectInlines(item.blocks))
    } else if (block.kind === 'table') {
      for (const cell of block.header) walk(cell)
      for (const row of block.rows) for (const cell of row) walk(cell)
    }
  }
  return found
}

test('raw HTML stays literal text and HTML escaping covers special characters', () => {
  assert.equal(
    escapeHtml(`<img src="x" onerror='alert(1)'> & <script>`),
    '&lt;img src=&quot;x&quot; onerror=&#39;alert(1)&#39;&gt; &amp; &lt;script&gt;',
  )

  const blocks = parseMarkdown(
    '<script>alert(1)</script>\n\n<img src=x onerror=alert(1)>\n\ninline <b>bold</b> text',
  )
  assert.equal(blocks.length, 3)
  assert.equal(blocks[0].kind, 'paragraph')
  assert.equal(inlineText(blocks[0].inlines), '<script>alert(1)</script>')
  assert.equal(blocks[1].kind, 'paragraph')
  assert.equal(inlineText(blocks[1].inlines), '<img src=x onerror=alert(1)>')
  assert.equal(blocks[2].kind, 'paragraph')
  assert.equal(inlineText(blocks[2].inlines), 'inline <b>bold</b> text')
  assert.equal(
    collectInlines(blocks).some((node) => node.kind === 'link' || node.kind === 'html'),
    false,
  )
})

test('dangerous URLs are rejected while http, https and mailto links are allowed', () => {
  for (const url of [
    'https://example.com/docs?q=1#top',
    'http://example.com',
    'mailto:dev@example.com?subject=Hi',
  ]) {
    assert.equal(safeMarkdownUrl(url), url)
  }
  for (const url of [
    'javascript:alert(1)',
    'JaVaScRiPt:alert(1)',
    'data:text/html,<script>alert(1)</script>',
    'vbscript:msgbox(1)',
    'file:///etc/passwd',
    '//evil.example/path',
    '/relative/path',
    'https://',
    'http://exa mple.com',
    'java\nscript:alert(1)',
    '',
  ]) {
    assert.equal(safeMarkdownUrl(url), null, `expected unsafe URL to be rejected: ${url}`)
  }

  const blocks = parseMarkdown(
    [
      '[safe](https://example.com/path)',
      '[mail](mailto:dev@example.com)',
      '[xss](javascript:alert(1))',
      '[data](data:text/html,<script>alert(1)</script>)',
      '[proto](//evil.example)',
      '<https://example.com/auto>',
      '<javascript:alert(1)>',
      '![remote](https://example.com/pixel.png)',
    ].join('\n\n'),
  )
  const links = collectInlines(blocks).filter((node) => node.kind === 'link')
  assert.deepEqual(
    links.map((link) => link.href),
    ['https://example.com/path', 'mailto:dev@example.com', 'https://example.com/auto'],
  )
  const xssBlock = blocks[2]
  assert.equal(xssBlock.kind, 'paragraph')
  assert.equal(collectInlines([xssBlock]).some((node) => node.kind === 'link'), false)
  assert.equal(inlineText(xssBlock.inlines), 'xss')
  // Remote images are never loaded or promoted to links.
  const imageBlock = blocks[7]
  assert.equal(collectInlines([imageBlock]).some((node) => node.kind === 'link'), false)
  assert.equal(inlineText(imageBlock.inlines), '![remote](https://example.com/pixel.png)')
})

test('markdown blocks and inline formatting parse into safe renderable nodes', () => {
  const markdown = [
    '# Title',
    '',
    'A **bold** *italic* ~~gone~~ `inline` and [link](https://example.com).',
    '',
    '> quoted **bold** text',
    '',
    '- one',
    '  - nested',
    '- [ ] todo',
    '- [x] done',
    '',
    '1. first',
    '2. second',
    '',
    '| Name | Value |',
    '| :--- | ---: |',
    '| a | 1 |',
    '| b | 2 |',
    '',
    '---',
    '',
    '```ts',
    'const x: number = 1',
    'console.log(x)',
    '```',
  ].join('\n')

  const blocks = parseMarkdown(markdown)
  const kinds = blocks.map((block) => block.kind)
  assert.deepEqual(kinds, [
    'heading',
    'paragraph',
    'blockquote',
    'list',
    'list',
    'table',
    'hr',
    'code',
  ])

  assert.equal(blocks[0].level, 1)
  assert.equal(inlineText(blocks[0].inlines), 'Title')

  const paragraph = blocks[1].inlines
  const strong = paragraph.find((node) => node.kind === 'strong')
  const emphasis = paragraph.find((node) => node.kind === 'emphasis')
  const strike = paragraph.find((node) => node.kind === 'strike')
  const code = paragraph.find((node) => node.kind === 'code')
  const link = paragraph.find((node) => node.kind === 'link')
  assert.equal(inlineText(strong.children), 'bold')
  assert.equal(inlineText(emphasis.children), 'italic')
  assert.equal(inlineText(strike.children), 'gone')
  assert.equal(code.text, 'inline')
  assert.equal(link.href, 'https://example.com')
  assert.equal(inlineText(link.children), 'link')

  assert.equal(blocks[2].blocks[0].kind, 'paragraph')
  assert.match(inlineText(blocks[2].blocks[0].inlines), /quoted bold text/)

  const unordered = blocks[3]
  assert.equal(unordered.ordered, false)
  assert.equal(unordered.items.length, 3)
  assert.equal(unordered.items[0].checked, null)
  assert.deepEqual(
    unordered.items[0].blocks.map((block) => block.kind),
    ['paragraph', 'list'],
  )
  assert.equal(unordered.items[1].checked, false)
  assert.equal(unordered.items[2].checked, true)

  const ordered = blocks[4]
  assert.equal(ordered.ordered, true)
  assert.equal(ordered.start, 1)
  assert.equal(ordered.items.length, 2)

  const table = blocks[5]
  assert.deepEqual(table.align, ['left', 'right'])
  assert.deepEqual(table.header.map(inlineText), ['Name', 'Value'])
  assert.deepEqual(table.rows.map((row) => row.map(inlineText)), [
    ['a', '1'],
    ['b', '2'],
  ])

  assert.equal(blocks[7].language, 'ts')
  assert.equal(blocks[7].code, 'const x: number = 1\nconsole.log(x)')
  assert.equal(isMarkdownPath('docs/README.md'), true)
  assert.equal(isMarkdownPath('docs/page.MDX'), true)
  assert.equal(isMarkdownPath('src/app.tsx'), false)
})

test('fenced code without closing fence and escaped pipes in tables are tolerated', () => {
  const blocks = parseMarkdown('```\nline 1\nline 2')
  assert.equal(blocks.length, 1)
  assert.equal(blocks[0].kind, 'code')
  assert.equal(blocks[0].language, '')
  assert.equal(blocks[0].code, 'line 1\nline 2')

  const table = parseMarkdown('| A | B |\n| --- | --- |\n| x \\| y | `z\\|w` |')
  assert.equal(table[0].kind, 'table')
  assert.deepEqual(table[0].rows[0].map(inlineText), ['x | y', 'z|w'])
})

test('CSV parser handles quotes, escaped quotes, CRLF, empty cells and TSV', () => {
  const csv = parseDelimited(
    'name,note,empty\r\n"Smith, Alice","said ""hi""",\r\n"multi\nline",plain,\r\n',
    'csv',
  )
  assert.equal(csv.delimiter, ',')
  assert.deepEqual(csv.rows, [
    ['name', 'note', 'empty'],
    ['Smith, Alice', 'said "hi"', ''],
    ['multi\nline', 'plain', ''],
  ])
  assert.equal(csv.totalRows, 3)
  assert.equal(csv.totalColumns, 3)
  assert.equal(csv.truncated, false)
  assert.equal(csv.unterminatedQuote, false)

  const tsv = parseDelimited('a\t"b\tc"\td\n1\t\t3', 'tsv')
  assert.equal(tsv.delimiter, '\t')
  assert.deepEqual(tsv.rows, [
    ['a', 'b\tc', 'd'],
    ['1', '', '3'],
  ])

  const unterminated = parseDelimited('a,"broken', 'csv')
  assert.equal(unterminated.unterminatedQuote, true)
  assert.deepEqual(unterminated.rows, [['a', 'broken']])

  const empty = parseDelimited('', 'csv')
  assert.deepEqual(empty.rows, [])
  assert.equal(empty.columns, 0)
})

test('CSV parser enforces row and column limits with truncation metadata', () => {
  const parsed = parseDelimited('a,b,c\n1,2,3\n4,5,6\n', 'csv', { maxRows: 2, maxColumns: 2 })
  assert.deepEqual(parsed.rows, [
    ['a', 'b'],
    ['1', '2'],
  ])
  assert.equal(parsed.columns, 2)
  assert.equal(parsed.totalRows, 3)
  assert.equal(parsed.totalColumns, 3)
  assert.equal(parsed.truncated, true)
  assert.equal(parsed.truncatedRows, true)
  assert.equal(parsed.truncatedColumns, true)
  assert.equal(parsed.maxRows, 2)
  assert.equal(parsed.maxColumns, 2)

  const defaults = parseDelimited('a,b\n', 'csv')
  assert.equal(defaults.maxRows, TABLE_MAX_ROWS)
  assert.equal(defaults.maxColumns, TABLE_MAX_COLUMNS)
  assert.equal(delimitedKindForPath('data/orders.CSV'), 'csv')
  assert.equal(delimitedKindForPath('data/export.tsv'), 'tsv')
  assert.equal(delimitedKindForPath('data/export.txt'), null)
})
