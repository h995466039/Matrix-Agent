// Test-only runner. Check the two independently committed fixture versions together.
import { readFileSync, existsSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { execFileSync } from 'node:child_process'

const { projects, revision } = JSON.parse(readFileSync(process.argv[2], 'utf8'))
const checks = projects.map(({ directory, code, commit }) => {
  const head = execFileSync('git', ['rev-parse', 'HEAD'], { cwd: directory, encoding: 'utf8' }).trim()
  return { name: `${code} 版本与交付一致`, passed: head === commit && !existsSync(join(directory, '.relay')) }
})
const load = (code, name) => {
  const { directory } = projects.find(project => project.code === code)
  writeFileSync(join(directory, 'isolated-test-output.txt'), 'scratch only')
  return JSON.parse(readFileSync(join(directory, name), 'utf8'))
}
const response = load('API', 'checkout-response.json')
const consumer = load('WEB', 'checkout-expectation.json')
checks.push({
  name: '接口响应覆盖页面所需字段',
  passed: consumer.fields.every(field => Object.hasOwn(response, field)),
  detail: consumer.fields.join(', '),
})
console.log(JSON.stringify({ revision, checks }))
