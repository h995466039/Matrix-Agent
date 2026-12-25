import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import test from 'node:test'
import { createTempGitRepo, createTestApp, fixtureCommand, makeTempDir } from './helper.js'

function key(prefix: string): string {
  return `${prefix}-${Math.random().toString(36).slice(2)}`
}

function makeFakeOpencode(root: string, tracePath: string): string {
  const scriptPath = path.join(root, 'fake-opencode-engine.mjs')
  const rules = [
    { action: '*', resource: '*', effect: 'deny' },
    { action: 'read', resource: '*', effect: 'allow' },
    { action: 'grep', resource: '*', effect: 'allow' },
    { action: 'glob', resource: '*', effect: 'allow' },
    { action: 'list', resource: '*', effect: 'allow' },
    { action: 'read', resource: '*.env', effect: 'deny' },
    { action: 'read', resource: '*.env.*', effect: 'deny' },
    { action: 'read', resource: '*.env.example', effect: 'allow' },
  ]
  const source = `#!/usr/bin/env node
import fs from 'node:fs'
const args = process.argv.slice(2)
const tracePath = ${JSON.stringify(tracePath)}
const writeTrace = (stdin) => fs.appendFileSync(tracePath, JSON.stringify({
  args,
  stdin,
  opencodeConfigContent: process.env.OPENCODE_CONFIG_CONTENT ?? null,
  disableProjectConfig: process.env.OPENCODE_DISABLE_PROJECT_CONFIG ?? null,
  opencodePermission: process.env.OPENCODE_PERMISSION ?? null,
}) + '\\n')
if (args.includes('--version') || args.includes('-v')) {
  process.stdout.write('2.4.4-engine-test\\n')
  process.exit(0)
}
if (args.includes('run') && args.includes('--help')) {
  process.stdout.write('opencode run [flags] [message...]\\n--format choice\\n--model string\\n--auto\\n--standalone\\n')
  process.exit(0)
}
if (args.includes('--standalone') && args.includes('debug') && args.includes('agents')) {
  process.stdout.write(JSON.stringify([{ id: 'build', mode: 'primary', hidden: false, permissions: ${JSON.stringify(rules)} }]))
  process.exit(0)
}
if (args.includes('run') && args.includes('--format') && !args.includes('--help')) {
  let stdin = ''
  process.stdin.setEncoding('utf8')
  process.stdin.on('data', (chunk) => { stdin += chunk })
  process.stdin.on('end', () => {
    writeTrace(stdin)
    process.stdout.write(JSON.stringify({ type: 'text', part: { type: 'text', text: 'OPENCODE_READONLY_OK ' + (stdin.includes('READONLY_TASK_MARKER') ? 'MARKER' : 'MISSING') } }) + '\\n')
    process.stdout.write(JSON.stringify({ type: 'step_finish', part: { reason: 'stop' } }) + '\\n')
  })
  setTimeout(() => process.exit(0), 2_000).unref()
} else {
  process.exit(1)
}
`
  fs.writeFileSync(scriptPath, source, 'utf8')
  if (process.platform === 'win32') {
    const wrapperPath = path.join(root, 'fake-opencode-engine.cmd')
    fs.writeFileSync(
      wrapperPath,
      `@echo off\r\n"${process.execPath}" "${scriptPath}" %*\r\n`,
      'utf8',
    )
    return wrapperPath
  }
  fs.chmodSync(scriptPath, 0o755)
  return scriptPath
}

async function waitForView(
  app: Awaited<ReturnType<typeof createTestApp>>['app'],
  conversationId: string,
  predicate: (view: any) => boolean,
  what: string,
  timeoutMs = 20_000,
): Promise<any> {
  const deadline = Date.now() + timeoutMs
  let last: any = null
  while (Date.now() < deadline) {
    const response = await app.inject({ method: 'GET', url: `/api/v1/conversations/${conversationId}` })
    assert.equal(response.statusCode, 200, response.body)
    last = response.json().data
    if (predicate(last)) return last
    await new Promise((resolve) => setTimeout(resolve, 50))
  }
  assert.fail(`Timed out waiting for ${what}: ${JSON.stringify(last).slice(0, 3000)}`)
}

test('OpenCode v2 engineering read-only task uses stdin prompt, --standalone and verified permissions', async (context) => {
  const root = makeTempDir('relay-opencode-engine-')
  const tracePath = path.join(root, 'opencode-trace.jsonl')
  const command = makeFakeOpencode(root, tracePath)
  const instance = await createTestApp(root, {
    commandOverrides: {
      PI: fixtureCommand('fake-pi'),
      DSH: fixtureCommand('fake-dsh'),
      OPENCODE: command,
    },
  })
  context.after(instance.close)
  const { app } = instance
  const repo = createTempGitRepo(root, 'opencode-engine-repo')
  const projectRes = await app.inject({
    method: 'POST',
    url: '/api/v1/projects',
    payload: { code: 'OCE', name: 'OpenCode Engine', path: repo, allowedHarnesses: ['OPENCODE'] },
  })
  assert.equal(projectRes.statusCode, 201, projectRes.body)
  const projectId = projectRes.json().data.project.id as string

  const created = await app.inject({
    method: 'POST',
    url: '/api/v1/studio/conversations',
    headers: { 'idempotency-key': key('oc-engine') },
    payload: {
      projectIds: [projectId],
      input: {
        clientId: 'oc-engine-task',
        body: 'READONLY_TASK_MARKER inspect README without modifying files',
        target: { kind: 'engine', id: 'eng-opencode', version: 1 },
        route: 'task',
        intent: 'inspect',
        timing: 'auto',
        projectIds: [projectId],
      },
    },
  })
  assert.equal(created.statusCode, 201, created.body)
  const conversationId = created.json().data.conversation.id as string

  let view = await waitForView(
    app,
    conversationId,
    (candidate) =>
      (candidate.plan?.state === 'proposed' && candidate.activeAttemptIds.length === 0) ||
      (candidate.attempts.length > 0 && candidate.activeAttemptIds.length === 0),
    'OpenCode plan or attempt',
  )
  if (view.plan?.state === 'proposed') {
    const auth = await app.inject({
      method: 'POST',
      url: `/api/v1/conversations/${conversationId}/actions`,
      headers: { 'idempotency-key': key('oc-engine-auth') },
      payload: {
        action: 'authorize',
        planId: view.plan.id,
        planVersion: view.plan.version,
        digest: view.plan.digest,
        expectedConversationRevision: view.conversation.revision,
      },
    })
    assert.equal(auth.statusCode, 200, auth.body)
    view = await waitForView(
      app,
      conversationId,
      (candidate) =>
        candidate.attempts.length > 0 &&
        candidate.activeAttemptIds.length === 0 &&
        candidate.attempts.every((attempt: any) => attempt.outcome !== 'pending'),
      'OpenCode attempt completion',
    )
  }
  const attempt = view.attempts.find((item: any) => item.harness === 'OPENCODE')
  assert.ok(attempt, 'OpenCode attempt should be recorded')
  assert.equal(attempt.outcome, 'completed')
  assert.equal(attempt.configSnapshot.readOnly, true)
  const replies = view.items.filter((item: any) => item.sourceType === 'attempt_reply').map((item: any) => item.body)
  assert.ok(replies.some((body: string) => body.includes('OPENCODE_READONLY_OK MARKER')), JSON.stringify(replies))

  const trace = fs
    .readFileSync(tracePath, 'utf8')
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean)
    .map((line) => JSON.parse(line))
  const run = trace.find((entry: any) => entry.args.includes('run'))
  assert.ok(run, 'OpenCode run invocation should be traced')
  assert.ok(run.args.includes('--standalone'))
  assert.ok(run.args.includes('--format'))
  assert.ok(run.args.includes('json'))
  assert.ok(!run.args.some((arg: string) => arg.includes('opencode-prompt.md')), 'prompt must not be a temp file arg')
  assert.ok(run.stdin.includes('READONLY_TASK_MARKER'))
  assert.equal(run.disableProjectConfig, '1')
  const config = JSON.parse(run.opencodeConfigContent)
  assert.ok(Array.isArray(config.permissions))
  assert.equal(config.permissions[0].effect, 'deny')
  assert.equal(config.share, 'disabled')
})
