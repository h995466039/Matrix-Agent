#!/usr/bin/env node
// Installs the RELAY control plane into the local PI agent:
//   - registers the `relay` MCP server in <agent-dir>/mcp.json
//   - writes the `relay-control` skill to <agent-dir>/skills/relay-control/SKILL.md
//
// Existing mcp.json content is merged and backed up first. When RELAY auth is
// enabled (RELAY_AUTH_TOKEN set in this shell), the MCP entry references
// ${RELAY_AUTH_TOKEN} instead of a literal token, so the file stays safe to
// keep on disk and share between sessions. Without a token no auth header is
// written, which is what PI needs when RELAY runs unauthenticated.
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

let controlPlaneSkill
try {
  controlPlaneSkill = await import('../backend/dist/control-plane-skill.js')
} catch {
  console.error('[relay] backend/dist/control-plane-skill.js is missing.')
  console.error('[relay] Run `npm run build` first, or use `npm run install:pi` which builds automatically.')
  process.exit(1)
}
const { buildControlPlaneSkillMarkdown, controlPlaneAddress } = controlPlaneSkill

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const agentDir = path.resolve(
  process.env.PI_CODING_AGENT_DIR || path.join(os.homedir(), '.pi', 'agent'),
)
const baseUrl = (
  process.env.RELAY_URL ||
  `http://127.0.0.1:${process.env.RELAY_PORT || '4080'}`
).replace(/\/+$/, '')
let parsedBase
try {
  parsedBase = new URL(baseUrl)
} catch {
  console.error(`[relay] Invalid RELAY_URL: ${baseUrl}`)
  process.exit(1)
}
const address = controlPlaneAddress({
  host: parsedBase.hostname,
  port: Number(parsedBase.port || '4080'),
  authToken: '',
})

function backup(file) {
  if (!fs.existsSync(file)) return undefined
  const stamp = new Date()
    .toISOString()
    .replace(/[-:]/g, '')
    .replace(/\..+/, '')
  const target = `${file}.relay-bak-${stamp}`
  fs.copyFileSync(file, target)
  return target
}

function readJson(file) {
  if (!fs.existsSync(file)) return undefined
  const text = fs.readFileSync(file, 'utf8').replace(/^\uFEFF/, '')
  if (!text.trim()) return undefined
  try {
    return JSON.parse(text)
  } catch (error) {
    throw new Error(`${file} is not valid JSON: ${error.message}`)
  }
}

fs.mkdirSync(agentDir, { recursive: true })

const mcpPath = path.join(agentDir, 'mcp.json')
const mcpBackup = backup(mcpPath)
const mcp = readJson(mcpPath) ?? {}
mcp.$schema = mcp.$schema ?? 'https://pi.dev/schemas/mcp.schema.json'
mcp.mcpServers = mcp.mcpServers ?? {}

const existing = mcp.mcpServers.relay ?? {}
const existingHeaders =
  existing.headers && typeof existing.headers === 'object' ? existing.headers : {}
const headers = { ...existingHeaders }
const relayPlaceholder = 'Bearer ${RELAY_AUTH_TOKEN}'
// Preserve an explicitly configured header/auth. Our own placeholder is
// installed only while RELAY_AUTH_TOKEN exists, because PI refuses to start a
// server whose header references an unset variable. When RELAY runs without a
// token (the default), no Authorization header is needed at all.
if (headers.Authorization === relayPlaceholder && !process.env.RELAY_AUTH_TOKEN) {
  delete headers.Authorization
}
if (!headers.Authorization && !existing.auth && process.env.RELAY_AUTH_TOKEN) {
  headers.Authorization = relayPlaceholder
}
const next = {
  ...existing,
  url: address.mcpUrl,
  exposure: existing.exposure ?? 'codemode',
  description:
    existing.description ??
    'RELAY multi-repository collaboration control plane. Use only when the task explicitly requires inspecting or changing RELAY itself.',
}
if (Object.keys(headers).length) next.headers = headers
else delete next.headers
mcp.mcpServers.relay = next
fs.writeFileSync(mcpPath, `${JSON.stringify(mcp, null, 2)}\n`, 'utf8')

const skillDir = path.join(agentDir, 'skills', 'relay-control')
fs.mkdirSync(skillDir, { recursive: true })
const skillPath = path.join(skillDir, 'SKILL.md')
fs.writeFileSync(skillPath, buildControlPlaneSkillMarkdown(address), { mode: 0o600 })

console.log(`[relay] PI agent directory: ${agentDir}`)
console.log(`[relay] MCP server "relay" registered at ${address.mcpUrl}`)
console.log(
  process.env.RELAY_AUTH_TOKEN
    ? '[relay] Auth: Authorization uses ${RELAY_AUTH_TOKEN}; PI must inherit that variable.'
    : '[relay] Auth: no RELAY_AUTH_TOKEN in this shell, so no Authorization header was written. Re-run with the token set if RELAY requires one.',
)
console.log(`[relay] Skill written to ${skillPath}`)
if (mcpBackup) console.log(`[relay] Backup: ${mcpBackup}`)
console.log('[relay] Verify with: pi mcp list')
console.log('[relay] Restart running PI sessions or run /reload to pick up changes.')
console.log(`[relay] Repository root: ${root}`)
