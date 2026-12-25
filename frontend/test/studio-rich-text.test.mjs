import assert from 'node:assert/strict'
import test from 'node:test'
import { parseRichTextBlocks } from '../src/studio/conversation/richTextModel.ts'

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
