// Opt-in local preview. Keep the same isolated CLI and Git environment as the browser suite.
import { once } from 'node:events'
import { fileURLToPath } from 'node:url'
import { join } from 'node:path'
import { apiFactory, makeRepo, makeRoot, ok, removeRoot, startRelay, stopRelay, waitFor } from './lib/harness.mjs'

const root = makeRoot()
let server
let expiry
let finish
const stopped = new Promise(resolve => { finish = resolve })
process.once('SIGINT', finish)
process.once('SIGTERM', finish)

try {
  const fixtures = fileURLToPath(new URL('../e2e/fixtures/checkout/', import.meta.url))
  server = await startRelay({ root, fakeHarnesses: true,
    jointRunner: fileURLToPath(new URL('../harness/checkout-joint.mjs', import.meta.url)),
  })
  const api = apiFactory(server)
  const post = async (path, body) => ok(await api('POST', path, body), path)
  const projectIds = []
  for (const [code, name] of [['API', '订单接口服务'], ['WEB', '订单网页端']]) {
    const { project } = await post('/projects', {
      code, name, path: makeRepo(root, code.toLowerCase(), join(fixtures, code.toLowerCase())), allowedHarnesses: ['PI'], autoCrossReview: false,
    })
    projectIds.push(project.id)
  }
  const { space } = await post('/spaces', { name: '订单协作演示 · 模拟引擎', projectIds })
  const title = '核对结算失败时的处理方式'
  const { mission } = await post(`/spaces/${space.id}/tasks`, { name: title, brief: title, intent: 'build' })
  const base = `/missions/${mission.id}`
  const snapshot = async () => ok(await api('GET', `${base}/collaboration`), 'snapshot')
  const note = await waitFor(async () => (await snapshot()).messages.find(m => m.context?.origin === 'live'), 'public update', 25000)
  await post(`${base}/control`, { action: 'hold', text: '先确认失败后的重试方式。' })
  await post(`${base}/control`, { action: 'direct', text: '先保留购物车，不自动重试', messageId: note.id })
  await waitFor(async () => {
    const state = await snapshot()
    return state.plan?.state === 'aligned' && state.pendingQuestions?.length === 1
      && state.messages.some(m => m.toProjectCode === 'WEB' && m.type === 'answer')
  }, 'peer answer and alignment', 35000)
  const checkTitle = '确认结算页需要的订单字段'
  const { mission: candidate } = await post(`/spaces/${space.id}/tasks`, { name: checkTitle, brief: checkTitle, intent: 'build' })
  const candidateBase = `/missions/${candidate.id}`
  const getCandidate = async () => ok(await api('GET', `${candidateBase}/collaboration`), 'candidate')
  await waitFor(async () => (await getCandidate()).plan?.state === 'aligned', 'alignment', 45000)
  await post(`${candidateBase}/implement`, {})
  await waitFor(async () => (await getCandidate()).delivery?.state === 'pending', 'delivery', 45000)
  const joint = `${candidateBase}/joint-tests`
  const { revision } = ok(await api('GET', joint), 'joint versions')
  const result = await post(joint, { revision })
  if (result.report?.state !== 'passed') throw new Error('Demo joint checks failed')
  console.log(`Relay demo: ${server.baseUrl}`)
  console.log('Open the order task and choose 协作现场. Disposable data and fake engines; expires in two hours.')
  process.send?.({ url: server.baseUrl, missionId: mission.id, spaceId: space.id, deliveryId: candidate.id })
  expiry = setTimeout(finish, 2 * 60 * 60 * 1000)
  await Promise.race([stopped, once(server.child, 'close')])
} finally {
  clearTimeout(expiry)
  await stopRelay(server?.child)
  removeRoot(root)
}
