#!/usr/bin/env node
// Test double for the collaboration core mediator. It follows the documented
// contract: argv[2] is a manifest, stdout is one JSON document.
import fs from 'node:fs'

const manifest = JSON.parse(fs.readFileSync(process.argv[2], 'utf8'))
const messages = manifest.messages.map((message) => {
  const body = String(message.body ?? '')
  if (body.includes('MEDIATOR_CRASH')) process.exit(2)
  // Everything that looks like a code, path, constant or status code is kept
  // verbatim in `facts`. A paraphrase may never carry meaning on its own.
  const tokens = new Set()
  for (const match of body.matchAll(/`([^`\n]{1,120})`/g)) tokens.add(match[1])
  for (const match of body.matchAll(/(?:^|\s)(\/[A-Za-z0-9_./-]+)/g)) tokens.add(match[1])
  for (const match of body.matchAll(/\b[A-Z][A-Z0-9]*_[A-Z0-9_]+\b/g)) tokens.add(match[0])
  for (const match of body.matchAll(/\b[1-5]\d{2}\b/g)) tokens.add(match[0])
  const dropped = body.includes('MEDIATOR_DROP')
  return {
    index: message.index,
    plain: message.type === 'answer'
      ? '已经确认过了，可以按下面的要点继续。'
      : '我们这边确认了一个结论，请按下面的要点配合。',
    facts: dropped ? [] : [...tokens],
    ...(message.type === 'question' ? { ask: '请确认是否按此执行。' } : {}),
  }
})
process.stdout.write(JSON.stringify({ schemaVersion: 1, messages }))
