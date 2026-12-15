#!/usr/bin/env node
/**
 * Collaboration core backed by the local PI CLI.
 *
 *   RELAY_MEDIATOR_COMMAND=<absolute path to this file>
 *   RELAY_MEDIATOR_MODEL=deepseek/deepseek-flash     optional, else PI default
 *
 * Contract (see docs/COCKPIT_REVIEW.md):
 *   argv[2] = manifest.json  { schemaVersion, language, mission, messages[] }
 *   stdout  = { schemaVersion, messages: [{ index, plain, facts[], ask? }] }
 *
 * The rewrite is checked again by the backend: every path, status code and
 * constant in the original must survive in `plain` or `facts`. This script only
 * asks the model; it never decides whether the result is acceptable.
 */
import { spawn } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

const manifestPath = process.argv[2]
if (!manifestPath) {
  console.error('Missing manifest path')
  process.exit(2)
}

const manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8').replace(/^\uFEFF/, ''))
const language = manifest?.language === 'en' ? 'English' : '简体中文'

const instruction = `你是多人协作系统的消息守门人。下面有若干条仓库之间发送的消息（JSON）。
请把每条消息改写成同事在群里说话的口吻，输出严格的 JSON，不要任何解释。

规则：
1. 每条消息只讲一件事：先给结论或希望对方做什么，再补一句原因或下一步。
2. 全部使用${language}，不用专业术语、不写代码、不写日志。禁止出现 handoff、worktree、thread、runId、artifact、checksum、DAG、upstream、downstream、payload、schema 这些词。
3. 原文中的接口路径、HTTP 状态码、常量名、字段名、文件名必须逐字保留，放进 facts 数组；plain 里可以用括号提一次。
4. facts 最多 6 条，每条不超过 200 字符。plain 不超过 240 字。
5. 如果原文是提问，用 ask 字段写一句“对方需要做什么”，否则省略 ask。
6. 不要编造原文没有的信息，不要合并或拆分消息，index 必须与输入一致。

输入：
${JSON.stringify({ messages: manifest.messages }, null, 2)}

只输出这样的 JSON：
{"schemaVersion":1,"messages":[{"index":0,"plain":"…","facts":["POST /checkout","422"],"ask":"…"}]}`

const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'relay-mediator-'))
const promptFile = path.join(temp, 'prompt.md')
fs.writeFileSync(promptFile, instruction, { mode: 0o600 })

const args = ['--mode', 'json', '--no-session', '--approve', '-p', `@${promptFile}`]
if (process.env.RELAY_MEDIATOR_MODEL) {
  const model = process.env.RELAY_MEDIATOR_MODEL.split(':')
  args.push('--model', model[0])
  if (model[1]) args.push('--thinking', model[1])
}

const PACKAGE = process.env.RELAY_PI_COMMAND || 'pi'
// Windows resolves `pi` through a .cmd shim, which needs a shell. Build one
// quoted command line instead of passing an args array to a shelled spawn.
const quote = value => (/^[A-Za-z0-9_@./:=+-]+$/.test(value) ? value : `"${value.replace(/"/g, '\\"')}"`)
const child = process.platform === 'win32'
  ? spawn([PACKAGE, ...args].map(quote).join(' '), { cwd: temp, stdio: ['ignore', 'pipe', 'pipe'], shell: true })
  : spawn(PACKAGE, args, { cwd: temp, stdio: ['ignore', 'pipe', 'pipe'] })
let stderr = ''
let buffer = ''
const text = []

const finish = (code, message) => {
  fs.rmSync(temp, { recursive: true, force: true, maxRetries: 3 })
  if (message) console.error(message)
  process.exit(code)
}
const timer = setTimeout(() => {
  try { child.kill('SIGKILL') } catch { /* already gone */ }
  finish(3, 'PI mediation timed out')
}, 120_000)

child.stdout.setEncoding('utf8')
child.stdout.on('data', chunk => {
  buffer += chunk
  let newline = buffer.indexOf('\n')
  while (newline !== -1) {
    const line = buffer.slice(0, newline).trim()
    buffer = buffer.slice(newline + 1)
    if (line) collect(line)
    newline = buffer.indexOf('\n')
  }
})
child.stderr.setEncoding('utf8')
child.stderr.on('data', chunk => { stderr = (stderr + chunk).slice(-2000) })

function collect(line) {
  if (!line.startsWith('{')) return
  let event
  try { event = JSON.parse(line) } catch { return }
  if (event?.type !== 'message_end') return
  const message = event.message
  if (!message || message.role !== 'assistant') return
  const content = typeof message.content === 'string'
    ? message.content
    : Array.isArray(message.content)
      ? message.content.map(part => (typeof part === 'string' ? part : part?.text ?? '')).join('')
      : ''
  if (content.trim()) text.push(content)
}

child.on('error', error => finish(4, `Unable to start PI: ${error.message}`))
child.on('close', code => {
  clearTimeout(timer)
  if (buffer.trim()) collect(buffer.trim())
  const answer = text.join('\n').trim()
  if (!answer) finish(5, `PI produced no assistant text${stderr ? `: ${stderr.slice(-400)}` : ''}`)
  const parsed = extractJson(answer)
  if (!parsed) finish(6, 'PI did not return valid JSON')
  finish(0)
})

function extractJson(value) {
  const fenced = value.match(/```(?:json)?\s*([\s\S]*?)```/)
  const candidates = [fenced?.[1], value]
  for (const candidate of candidates) {
    if (!candidate) continue
    const start = candidate.indexOf('{')
    const end = candidate.lastIndexOf('}')
    if (start === -1 || end <= start) continue
    try {
      const parsed = JSON.parse(candidate.slice(start, end + 1))
      if (parsed && Array.isArray(parsed.messages)) {
        parsed.schemaVersion ??= 1
        process.stdout.write(JSON.stringify(parsed))
        return true
      }
    } catch { /* try the next candidate */ }
  }
  return false
}
