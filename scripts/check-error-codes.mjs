import { readdirSync, readFileSync } from 'node:fs'
const dir = 'backend/src'
const unionFile = readFileSync(`${dir}/errors.ts`, 'utf8')
const union = new Set([...unionFile.matchAll(/^\s*\|\s*'([A-Z0-9_]+)'/gm)].map((m) => m[1]))
const used = new Set()
for (const f of readdirSync(dir).filter((f) => f.endsWith('.ts'))) {
  const text = readFileSync(`${dir}/${f}`, 'utf8')
  for (const m of text.matchAll(/new ApiError\(\s*\d+,\s*'([A-Z0-9_]+)'/g)) used.add(m[1])
}
console.log('missing codes:', [...used].filter((c) => !union.has(c)))
console.log('unused union codes:', [...union].filter((c) => !used.has(c)))
