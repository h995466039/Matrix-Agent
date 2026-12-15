#!/usr/bin/env node
/**
 * Measure the collaboration core against realistic technical messages.
 *
 *   node --import tsx scripts/measure-mediation.mjs [--model deepseek-flash] [--runs 3]
 *
 * Reports, per run: wall-clock latency, how many rewrites the backend accepted,
 * why the rest were rejected, and how plain the accepted text actually is.
 * The corpus is deliberately adversarial: paths, status codes, constants,
 * English jargon and Chinese mixed together.
 */
import { execFile } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { checkMediation } from '../backend/src/collaboration/mediation.ts'
import { findJargon, stripMachineOutput } from '../backend/src/collaboration/plain-language.ts'

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const argv = process.argv.slice(2)
const flag = (name, fallback) => {
  const index = argv.indexOf(`--${name}`)
  return index === -1 ? fallback : argv[index + 1]
}
const model = flag('model', process.env.RELAY_MEDIATOR_MODEL || 'deepseek-flash')
const runs = Number(flag('runs', '3'))

const corpus = [
  { from: 'API', to: 'WEB', type: 'answer', topic: '扣款失败',
    body: 'The `POST /checkout` endpoint returns 422 CART_EMPTY when the cart is empty. We do not create an order row in that case; the worktree artifact holds the trace at /relay/out/trace-8.json.' },
  { from: 'WEB', to: 'API', type: 'question', topic: '订单号',
    body: 'Does a failed charge create an order row? Is `orderId` present in the 409 response, and should the SPA retry `POST /orders/{id}/retry`?' },
  { from: 'AUTH', to: 'WEB', type: 'note', topic: '登录过期',
    body: 'Refresh tokens now expire after 30 days; `POST /auth/refresh` returns 401 TOKEN_EXPIRED. Update the DAG so the redirect step runs before the payload is sent.' },
  { from: 'API', to: 'AUTH', type: 'decision', topic: '错误码',
    body: 'Decision: unify error codes as `PAYMENT_DECLINED` and `CART_EMPTY`. Downstream services must not branch on the HTTP status alone; the schema for `error.code` is in openapi.yaml.' },
  { from: 'WEB', to: 'API', type: 'escalation', topic: '字段缺失',
    body: 'Blocking: the response for `GET /orders/{id}` is missing `paidAt`, so the receipt screen cannot show the payment time. artifacts/receipt-diff.png shows the gap.' },
  { from: 'AUTH', to: 'API', type: 'answer', topic: '鉴权头',
    body: 'Use the `Authorization: Bearer <token>` header. `AUTH_SESSION_COOKIE` is deprecated and will return 410 after the migration commit 3f9a2c1.' },
  { from: 'WEB', to: 'API', type: 'note', topic: '日志粘贴',
    body: 'Payments fail on the review step. Here is the log:\n```\nTypeError: cannot read paidAt of undefined\n    at Receipt.render (/app/src/receipt.tsx:88:14)\n    at renderWithHooks (react-dom.development.js:14985:18)\n```\nThe artifact receipt-crash.png shows the screen.' },
  { from: 'API', to: 'WEB', type: 'answer', topic: '超时设置',
    body: 'Set the client timeout to 15000 ms for `POST /payments`; the gateway upstream is slow and returns 504 GATEWAY_TIMEOUT otherwise. See config/payments.toml.' },
  { from: 'AUTH', to: 'WEB', type: 'question', topic: '登出',
    body: 'Should `POST /auth/logout` also revoke the refresh token when the session already expired, or is a 401 SESSION_GONE enough for the UI to clear local state?' },
  { from: 'API', to: 'AUTH', type: 'note', topic: '字段改名',
    body: 'We renamed `cartTotal` to `totalAmount` in the order schema; the old field is still returned for 30 days under the compatibility flag LEGACY_FIELDS.' },
  { from: 'WEB', to: 'AUTH', type: 'decision', topic: '登录态',
    body: 'Decision: on 401 TOKEN_EXPIRED the SPA calls `POST /auth/refresh` once, then retries the original request at most twice. No global redirect from the fetch layer.' },
  { from: 'API', to: 'WEB', type: 'escalation', topic: '阻塞',
    body: 'Blocked: the payout service returns 503 for every request since the deploy; we cannot verify `POST /payouts` end to end. Need a decision on whether to ship with the feature flag PAYOUTS_V2 off.' },
]

async function once(index) {
  // Mirror the pipeline: machine output is stripped before the model or the
  // checker sees a body, so a stack frame can never reach `facts`.
  const cleaned = corpus.map(item => ({ ...item, body: stripMachineOutput(item.body).text }))
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'relay-measure-'))
  const manifest = path.join(dir, 'manifest.json')
  fs.writeFileSync(manifest, JSON.stringify({
    schemaVersion: 1, language: 'zh', mission: { code: 'MSN-MEASURE', name: '结算联调' },
    messages: cleaned.map((item, i) => ({ index: i, ...item })),
  }))
  const started = Date.now()
  const result = await new Promise(resolve => {
    execFile(process.execPath, [path.join(root, 'scripts/mediator-pi.mjs'), manifest], {
      cwd: dir, timeout: 180_000, maxBuffer: 2 * 1024 * 1024,
      env: { ...process.env, RELAY_MEDIATOR_MODEL: model },
    }, (error, stdout, stderr) => resolve({ error, stdout, stderr }))
  })
  const elapsed = Date.now() - started
  fs.rmSync(dir, { recursive: true, force: true, maxRetries: 3 })
  if (result.error || !result.stdout.trim()) {
    return { index, elapsed, error: String(result.error?.message || result.stderr).slice(0, 200) }
  }
  let payload
  try { payload = JSON.parse(result.stdout) } catch { return { index, elapsed, error: 'mediator printed invalid JSON' } }
  const byIndex = new Map(payload.messages.map(item => [item.index, item]))
  const rows = cleaned.map((item, i) => {
    const candidate = byIndex.get(i)
    if (!candidate) return { i, accepted: false, reason: 'missing message in response' }
    const check = checkMediation(item.body, {
      plain: String(candidate.plain ?? ''), facts: Array.isArray(candidate.facts) ? candidate.facts : [],
    })
    return {
      i, accepted: check.ok, reason: check.errors.slice(0, 2).join('; '),
      plain: String(candidate.plain ?? ''), facts: candidate.facts?.length ?? 0,
      jargon: check.ok ? findJargon(String(candidate.plain ?? '')).length : undefined,
    }
  })
  return { index, elapsed, rows }
}

const results = []
for (let i = 0; i < runs; i++) {
  process.stderr.write(`run ${i + 1}/${runs} …\n`)
  results.push(await once(i))
}

const ok = results.filter(r => !r.error)
const failed = results.filter(r => r.error)
const latencies = ok.map(r => r.elapsed).sort((a, b) => a - b)
const accepted = ok.flatMap(r => r.rows).filter(r => r.accepted)
const rejected = ok.flatMap(r => r.rows).filter(r => !r.accepted)
const total = ok.reduce((sum, r) => sum + r.rows.length, 0)
const plainLengths = accepted.map(r => r.plain.length).sort((a, b) => a - b)
const median = list => (list.length ? list[Math.floor(list.length / 2)] : 0)

console.log(JSON.stringify({
  model,
  runs: results.length,
  failedRuns: failed.length,
  failures: failed.map(f => f.error),
  latencyMs: { min: latencies[0] ?? 0, median: median(latencies), max: latencies.at(-1) ?? 0 },
  messages: total,
  accepted: accepted.length,
  passRate: total ? Number((accepted.length / total).toFixed(2)) : 0,
  plainChars: { median: median(plainLengths), max: plainLengths.at(-1) ?? 0 },
  jargonLeftInPlain: accepted.reduce((sum, r) => sum + (r.jargon ?? 0), 0),
  rejectionReasons: [...new Set(rejected.map(r => r.reason))].slice(0, 6),
  samples: accepted.slice(0, 3).map(r => ({ plain: r.plain, facts: r.facts })),
}, null, 2))
