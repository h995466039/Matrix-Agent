import assert from 'node:assert/strict'
import test from 'node:test'
import {
  CODE_COLLAPSE_CHAR_THRESHOLD,
  CODE_COLLAPSE_LINE_THRESHOLD,
  inlinePlainText,
  parseInlineTokens,
  parseMarkdownBlocks,
  parseRichTextBlocks,
  parseRichTextDocument,
  sanitizeLinkUrl,
  shouldCollapseCode,
} from '../src/studio/conversation/richTextModel.ts'

/* ---------- Existing fenced-code behavior ---------- */

test('untagged fenced code starts on the line after the opening fence', () => {
  const blocks = parseRichTextBlocks('before\n```\nline 1\nline 2\n```\nafter')
  assert.deepEqual(blocks, [
    { kind: 'text', text: 'before\n' },
    { kind: 'code', lang: '', code: 'line 1\nline 2' },
    { kind: 'text', text: 'after' },
  ])
  const code = blocks.find((block) => block.kind === 'code')
  assert.equal(code.code.startsWith('\n'), false)
  assert.equal(code.code.endsWith('\n'), false)
})

test('tagged fences normalize CRLF, trim language labels and keep trailing text', () => {
  const blocks = parseRichTextBlocks(
    '```  TypeScript  \r\nconst a = 1\r\nconst b = 2\r\n```\r\nnext line',
  )
  assert.deepEqual(blocks, [
    { kind: 'code', lang: 'TypeScript', code: 'const a = 1\nconst b = 2' },
    { kind: 'text', text: 'next line' },
  ])
})

test('longer fences preserve inner triple backticks and unclosed fences keep their body', () => {
  assert.deepEqual(parseRichTextBlocks('````md\n```ts\nconst x = 1\n```\n````'), [
    { kind: 'code', lang: 'md', code: '```ts\nconst x = 1\n```' },
  ])
  assert.deepEqual(parseRichTextBlocks('```sh\necho hi\necho again\n'), [
    { kind: 'code', lang: 'sh', code: 'echo hi\necho again' },
  ])
})

test('empty fences, inline fences and plain text flatten safely', () => {
  assert.deepEqual(parseRichTextBlocks(''), [])
  assert.deepEqual(parseRichTextBlocks('plain `inline` text'), [
    { kind: 'text', text: 'plain `inline` text' },
  ])
  assert.deepEqual(parseRichTextBlocks('```\n```'), [{ kind: 'code', lang: '', code: '' }])
  assert.deepEqual(parseRichTextBlocks('```ts\n```'), [{ kind: 'code', lang: 'ts', code: '' }])
  assert.deepEqual(parseRichTextBlocks('```code```'), [
    { kind: 'code', lang: '', code: 'code' },
  ])
})

/* ---------- Inline Markdown ---------- */

test('inline emphasis, strong, strong+em, del and code tokens', () => {
  assert.deepEqual(parseInlineTokens('plain **bold** *em* ***both*** ~~gone~~ `code`'), [
    { kind: 'text', text: 'plain ' },
    { kind: 'strong', children: [{ kind: 'text', text: 'bold' }] },
    { kind: 'text', text: ' ' },
    { kind: 'em', children: [{ kind: 'text', text: 'em' }] },
    { kind: 'text', text: ' ' },
    {
      kind: 'strong',
      children: [{ kind: 'em', children: [{ kind: 'text', text: 'both' }] }],
    },
    { kind: 'text', text: ' ' },
    { kind: 'del', children: [{ kind: 'text', text: 'gone' }] },
    { kind: 'text', text: ' ' },
    { kind: 'code', code: 'code' },
  ])
})

test('underscore emphasis respects word boundaries and nested mixed runs parse', () => {
  assert.deepEqual(parseInlineTokens('__bold__ _em_ ___both___'), [
    { kind: 'strong', children: [{ kind: 'text', text: 'bold' }] },
    { kind: 'text', text: ' ' },
    { kind: 'em', children: [{ kind: 'text', text: 'em' }] },
    { kind: 'text', text: ' ' },
    {
      kind: 'strong',
      children: [{ kind: 'em', children: [{ kind: 'text', text: 'both' }] }],
    },
  ])
  assert.deepEqual(parseInlineTokens('foo_bar_baz __init__'), [
    { kind: 'text', text: 'foo_bar_baz ' },
    { kind: 'strong', children: [{ kind: 'text', text: 'init' }] },
  ])
  assert.deepEqual(parseInlineTokens('**bold and *italic***'), [
    {
      kind: 'strong',
      children: [
        { kind: 'text', text: 'bold and ' },
        { kind: 'em', children: [{ kind: 'text', text: 'italic' }] },
      ],
    },
  ])
  assert.deepEqual(parseInlineTokens('*italic and **bold***'), [
    {
      kind: 'em',
      children: [
        { kind: 'text', text: 'italic and ' },
        { kind: 'strong', children: [{ kind: 'text', text: 'bold' }] },
      ],
    },
  ])
})

test('unclosed emphasis delimiters stay literal plain text', () => {
  assert.deepEqual(parseInlineTokens('**unclosed and *open'), [
    { kind: 'text', text: '**unclosed and *open' },
  ])
  assert.deepEqual(parseInlineTokens('~~open'), [{ kind: 'text', text: '~~open' }])
})

test('markdown is never parsed inside inline code', () => {
  assert.deepEqual(parseInlineTokens('`**bold** [x](https://a.test) https://b.test`'), [
    { kind: 'code', code: '**bold** [x](https://a.test) https://b.test' },
  ])
  assert.deepEqual(parseInlineTokens('run `const x = 1` now'), [
    { kind: 'text', text: 'run ' },
    { kind: 'code', code: 'const x = 1' },
    { kind: 'text', text: ' now' },
  ])
})

/* ---------- Links ---------- */

test('safe links parse and bare http(s) URLs auto-link without trailing punctuation', () => {
  assert.deepEqual(parseInlineTokens('[docs](https://example.com/a_(b))'), [
    {
      kind: 'link',
      href: 'https://example.com/a_(b)',
      children: [{ kind: 'text', text: 'docs' }],
    },
  ])
  assert.deepEqual(parseInlineTokens('mail [team](mailto:hi@example.com)'), [
    { kind: 'text', text: 'mail ' },
    {
      kind: 'link',
      href: 'mailto:hi@example.com',
      children: [{ kind: 'text', text: 'team' }],
    },
  ])
  assert.deepEqual(parseInlineTokens('[**docs**](https://example.com)'), [
    {
      kind: 'link',
      href: 'https://example.com',
      children: [
        { kind: 'strong', children: [{ kind: 'text', text: 'docs' }] },
      ],
    },
  ])
  assert.deepEqual(parseInlineTokens('see https://example.com/x, now.'), [
    { kind: 'text', text: 'see ' },
    {
      kind: 'link',
      href: 'https://example.com/x',
      children: [{ kind: 'text', text: 'https://example.com/x' }],
    },
    { kind: 'text', text: ', now.' },
  ])
  assert.deepEqual(parseInlineTokens('(https://example.com/a_(b)).'), [
    { kind: 'text', text: '(' },
    {
      kind: 'link',
      href: 'https://example.com/a_(b)',
      children: [{ kind: 'text', text: 'https://example.com/a_(b)' }],
    },
    { kind: 'text', text: ').' },
  ])
  // No nested links inside labels.
  assert.deepEqual(parseInlineTokens('[https://a.test](https://b.test)'), [
    {
      kind: 'link',
      href: 'https://b.test',
      children: [{ kind: 'text', text: 'https://a.test' }],
    },
  ])
})

test('unsafe or relative link destinations render as literal plain text', () => {
  const badTargets = [
    'javascript:alert(1)',
    'data:text/html,hi',
    'vbscript:msgbox',
    'file:///etc/passwd',
    '/relative/path',
    '//evil.example',
    'https://example.com/a b',
  ]
  for (const target of badTargets) {
    const source = `[x](${target})`
    const tokens = parseInlineTokens(source)
    assert.equal(
      tokens.some((token) => token.kind === 'link'),
      false,
      `unexpected link for ${target}`,
    )
    assert.equal(inlinePlainText(tokens), source)
  }
  assert.deepEqual(parseInlineTokens('hi@example.com'), [
    { kind: 'text', text: 'hi@example.com' },
  ])
})

test('sanitizeLinkUrl allows only absolute http(s) and mailto destinations', () => {
  assert.equal(sanitizeLinkUrl(' https://example.com/a?b=1#c '), 'https://example.com/a?b=1#c')
  assert.equal(sanitizeLinkUrl('<mailto:hi@example.com>'), 'mailto:hi@example.com')
  assert.equal(sanitizeLinkUrl('HTTPS://EXAMPLE.COM'), 'HTTPS://EXAMPLE.COM')
  assert.equal(sanitizeLinkUrl('http://localhost:8080/x'), 'http://localhost:8080/x')
  assert.equal(sanitizeLinkUrl('javascript:alert(1)'), null)
  assert.equal(sanitizeLinkUrl('data:text/plain,hi'), null)
  assert.equal(sanitizeLinkUrl('file:///etc/passwd'), null)
  assert.equal(sanitizeLinkUrl('/relative'), null)
  assert.equal(sanitizeLinkUrl('//evil.example'), null)
  assert.equal(sanitizeLinkUrl('http://'), null)
  assert.equal(sanitizeLinkUrl('mailto:'), null)
  assert.equal(sanitizeLinkUrl('https://example.com/a b'), null)
  assert.equal(sanitizeLinkUrl(''), null)
})

test('inlinePlainText flattens styling tokens to readable text', () => {
  assert.equal(
    inlinePlainText(parseInlineTokens('A **bold** [link](https://a.test) `code` ~~gone~~')),
    'A bold link code gone',
  )
})

/* ---------- Block Markdown ---------- */

test('markdown headings and paragraphs preserve line breaks', () => {
  assert.deepEqual(
    parseMarkdownBlocks('# Title\n\n## Section ##\n\npara line 1\npara line 2'),
    [
      { kind: 'heading', level: 1, inlines: [{ kind: 'text', text: 'Title' }] },
      { kind: 'heading', level: 2, inlines: [{ kind: 'text', text: 'Section' }] },
      {
        kind: 'paragraph',
        inlines: [{ kind: 'text', text: 'para line 1\npara line 2' }],
      },
    ],
  )
  assert.deepEqual(parseMarkdownBlocks('#### Four\n##### Five\n#NoSpace'), [
    { kind: 'heading', level: 4, inlines: [{ kind: 'text', text: 'Four' }] },
    {
      kind: 'paragraph',
      inlines: [{ kind: 'text', text: '##### Five\n#NoSpace' }],
    },
  ])
  assert.deepEqual(parseMarkdownBlocks('line one\r\nline two'), [
    { kind: 'paragraph', inlines: [{ kind: 'text', text: 'line one\nline two' }] },
  ])
  assert.deepEqual(parseMarkdownBlocks(''), [])
  assert.deepEqual(parseRichTextDocument(''), [])
})

test('unordered, ordered, nested and task lists parse', () => {
  assert.deepEqual(
    parseMarkdownBlocks('- one\n- two\n  - nested a\n  - nested b\n- [x] done\n- [ ] todo'),
    [
      {
        kind: 'list',
        ordered: false,
        start: 1,
        items: [
          {
            inlines: [{ kind: 'text', text: 'one' }],
            checked: null,
            children: [],
          },
          {
            inlines: [{ kind: 'text', text: 'two' }],
            checked: null,
            children: [
              {
                kind: 'list',
                ordered: false,
                start: 1,
                items: [
                  {
                    inlines: [{ kind: 'text', text: 'nested a' }],
                    checked: null,
                    children: [],
                  },
                  {
                    inlines: [{ kind: 'text', text: 'nested b' }],
                    checked: null,
                    children: [],
                  },
                ],
              },
            ],
          },
          {
            inlines: [{ kind: 'text', text: 'done' }],
            checked: true,
            children: [],
          },
          {
            inlines: [{ kind: 'text', text: 'todo' }],
            checked: false,
            children: [],
          },
        ],
      },
    ],
  )
  assert.deepEqual(parseMarkdownBlocks('3. third\n4. fourth'), [
    {
      kind: 'list',
      ordered: true,
      start: 3,
      items: [
        { inlines: [{ kind: 'text', text: 'third' }], checked: null, children: [] },
        { inlines: [{ kind: 'text', text: 'fourth' }], checked: null, children: [] },
      ],
    },
  ])
  assert.deepEqual(parseMarkdownBlocks('7) seven'), [
    {
      kind: 'list',
      ordered: true,
      start: 7,
      items: [{ inlines: [{ kind: 'text', text: 'seven' }], checked: null, children: [] }],
    },
  ])
})

test('lists handle loose siblings, indented continuation and stop before paragraphs', () => {
  assert.deepEqual(parseMarkdownBlocks('1. first\n\n2. second'), [
    {
      kind: 'list',
      ordered: true,
      start: 1,
      items: [
        { inlines: [{ kind: 'text', text: 'first' }], checked: null, children: [] },
        { inlines: [{ kind: 'text', text: 'second' }], checked: null, children: [] },
      ],
    },
  ])
  assert.deepEqual(parseMarkdownBlocks('- item\n  continuation\n\nparagraph'), [
    {
      kind: 'list',
      ordered: false,
      start: 1,
      items: [
        {
          inlines: [{ kind: 'text', text: 'item' }],
          checked: null,
          children: [
            {
              kind: 'paragraph',
              inlines: [{ kind: 'text', text: 'continuation' }],
            },
          ],
        },
      ],
    },
    { kind: 'paragraph', inlines: [{ kind: 'text', text: 'paragraph' }] },
  ])
})

test('blockquotes and horizontal rules parse', () => {
  assert.deepEqual(parseMarkdownBlocks('> quoted **text**\n>\n> - item'), [
    {
      kind: 'blockquote',
      blocks: [
        {
          kind: 'paragraph',
          inlines: [
            { kind: 'text', text: 'quoted ' },
            { kind: 'strong', children: [{ kind: 'text', text: 'text' }] },
          ],
        },
        {
          kind: 'list',
          ordered: false,
          start: 1,
          items: [
            { inlines: [{ kind: 'text', text: 'item' }], checked: null, children: [] },
          ],
        },
      ],
    },
  ])
  assert.deepEqual(parseMarkdownBlocks('---\n***\n_ _ _'), [
    { kind: 'rule' },
    { kind: 'rule' },
    { kind: 'rule' },
  ])
  assert.deepEqual(parseMarkdownBlocks('***not a rule***'), [
    {
      kind: 'paragraph',
      inlines: [
        {
          kind: 'strong',
          children: [{ kind: 'em', children: [{ kind: 'text', text: 'not a rule' }] }],
        },
      ],
    },
  ])
})

test('GFM pipe tables parse alignment, pad rows and keep escaped pipes', () => {
  const source = [
    '| Name | Qty | Note |',
    '| :--- | ---: | :---: |',
    '| Apple | 2 | **fresh** |',
    '| Pear | 5 |',
    '| Pipe | 1 | a \\| b | extra |',
  ].join('\n')
  assert.deepEqual(parseMarkdownBlocks(source), [
    {
      kind: 'table',
      align: ['left', 'right', 'center'],
      header: [
        [{ kind: 'text', text: 'Name' }],
        [{ kind: 'text', text: 'Qty' }],
        [{ kind: 'text', text: 'Note' }],
      ],
      rows: [
        [
          [{ kind: 'text', text: 'Apple' }],
          [{ kind: 'text', text: '2' }],
          [{ kind: 'strong', children: [{ kind: 'text', text: 'fresh' }] }],
        ],
        [
          [{ kind: 'text', text: 'Pear' }],
          [{ kind: 'text', text: '5' }],
          [],
        ],
        [
          [{ kind: 'text', text: 'Pipe' }],
          [{ kind: 'text', text: '1' }],
          [{ kind: 'text', text: 'a | b' }],
        ],
      ],
    },
  ])
  assert.deepEqual(parseMarkdownBlocks('a | b\nnot separator'), [
    { kind: 'paragraph', inlines: [{ kind: 'text', text: 'a | b\nnot separator' }] },
  ])
  assert.deepEqual(parseMarkdownBlocks('a | b\n--- | nope'), [
    { kind: 'paragraph', inlines: [{ kind: 'text', text: 'a | b\n--- | nope' }] },
  ])
  assert.deepEqual(parseMarkdownBlocks('| Only |\n| --- |\n| cell |'), [
    {
      kind: 'table',
      align: [null],
      header: [[{ kind: 'text', text: 'Only' }]],
      rows: [[[{ kind: 'text', text: 'cell' }]]],
    },
  ])
})

/* ---------- Fences + Markdown document ---------- */

test('markdown is never parsed inside fenced code blocks', () => {
  const fence = '```'
  const doc = parseRichTextDocument(
    `${fence}md\n# heading\n**bold** [x](https://a.test)\n- item\n${fence}`,
  )
  assert.deepEqual(doc, [
    {
      kind: 'code',
      lang: 'md',
      code: '# heading\n**bold** [x](https://a.test)\n- item',
      collapsible: false,
    },
  ])
})

test('document parser combines markdown blocks, inline formatting and code fences', () => {
  const source = [
    '# Plan',
    '',
    'Read **this** and [docs](https://example.com/docs).',
    '',
    '> note',
    '',
    '- [x] done',
    '',
    '```ts',
    'const x = 1',
    '```',
    '',
    '| A | B |',
    '| - | - |',
    '| 1 | 2 |',
  ].join('\n')
  const nodes = parseRichTextDocument(source)
  assert.deepEqual(
    nodes.map((node) => node.kind),
    ['heading', 'paragraph', 'blockquote', 'list', 'code', 'table'],
  )
  assert.deepEqual(nodes[4], {
    kind: 'code',
    lang: 'ts',
    code: 'const x = 1',
    collapsible: false,
  })
  assert.equal(nodes[1].inlines[1].kind, 'strong')
  assert.equal(nodes[1].inlines[3].kind, 'link')
  assert.equal(nodes[1].inlines[3].href, 'https://example.com/docs')
  assert.deepEqual(nodes[2].blocks, [
    { kind: 'paragraph', inlines: [{ kind: 'text', text: 'note' }] },
  ])
  assert.equal(nodes[3].items[0].checked, true)
  assert.deepEqual(nodes[5].align, [null, null])
})

test('plain text document keeps line breaks and segments around fences', () => {
  assert.deepEqual(parseRichTextDocument('first\nsecond'), [
    { kind: 'paragraph', inlines: [{ kind: 'text', text: 'first\nsecond' }] },
  ])
  assert.deepEqual(parseRichTextDocument('before\n```\ncode\n```\nafter'), [
    { kind: 'paragraph', inlines: [{ kind: 'text', text: 'before' }] },
    { kind: 'code', lang: '', code: 'code', collapsible: false },
    { kind: 'paragraph', inlines: [{ kind: 'text', text: 'after' }] },
  ])
})

/* ---------- Code collapse metadata ---------- */

test('long code blocks expose collapse metadata at line/char thresholds', () => {
  assert.equal(CODE_COLLAPSE_LINE_THRESHOLD, 18)
  assert.equal(CODE_COLLAPSE_CHAR_THRESHOLD, 1400)

  const lines18 = Array.from({ length: 18 }, (_, index) => `line ${index + 1}`).join('\n')
  const lines19 = Array.from({ length: 19 }, (_, index) => `line ${index + 1}`).join('\n')
  assert.equal(shouldCollapseCode(''), false)
  assert.equal(shouldCollapseCode(lines18), false)
  assert.equal(shouldCollapseCode(lines19), true)
  assert.equal(shouldCollapseCode(lines18 + '\n'), true)
  assert.equal(shouldCollapseCode(lines18.replace('line 1', 'x'.repeat(1400))), true)
  assert.equal(shouldCollapseCode('x'.repeat(1400)), false)
  assert.equal(shouldCollapseCode('x'.repeat(1401)), true)

  assert.deepEqual(parseRichTextDocument('```ts\nconst a = 1\n```'), [
    { kind: 'code', lang: 'ts', code: 'const a = 1', collapsible: false },
  ])
  const longNodes = parseRichTextDocument('```\n' + lines19 + '\n```')
  assert.equal(longNodes.length, 1)
  assert.equal(longNodes[0].kind, 'code')
  assert.equal(longNodes[0].lang, '')
  assert.equal(longNodes[0].collapsible, true)
  assert.equal(longNodes[0].code, lines19)
})
