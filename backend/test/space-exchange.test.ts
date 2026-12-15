import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import test, { type TestContext } from 'node:test'
import type { RelayAppInstance } from '../src/app.js'
import { RelayDatabase } from '../src/db.js'
import { prepareSpaceExchange, publishSpaceExchange, type SpaceExchangeTurn } from '../src/space-exchange.js'
import type { Project, Space } from '../src/types.js'
import { createTempGitRepo, createTestApp, makeTempDir } from './helper.js'

async function fixture(t: TestContext) {
  const root = makeTempDir('relay-exchange-')
  const instance = await createTestApp(root)
  t.after(() => instance.close())
  const register = (code: string) => instance.services.projects.register({
    code, name: code, path: createTempGitRepo(root, code), allowedHarnesses: ['PI'],
  })
  const first = await register('API')
  return { root, instance, first, register }
}

// Persist the same run/worktree binding used by the hooks, without dispatching
// an engine. createTestApp uses an isolated database and only fake CLI paths.
async function turn(instance: RelayAppInstance, missionId: string, project: Project): Promise<SpaceExchangeTurn> {
  const worktree = path.join(project.worktreeRoot, project.code, missionId)
  fs.mkdirSync(worktree, { recursive: true })
  const { run } = await instance.services.runs.createRun({
    missionId, projectId: project.id, worktree, baseCommit: project.lastCommit,
    task: 'Share an interface', prompt: 'MODE:NOOP', deferStart: true, skipProbe: true,
  })
  instance.services.db.prepare("UPDATE runs SET state = 'running' WHERE id = ?").run(run.id)
  return { missionId, projectId: project.id, worktree, runId: run.id }
}

function finish(instance: RelayAppInstance, input: SpaceExchangeTurn, state = 'waiting') {
  instance.services.db.prepare('UPDATE runs SET state = ? WHERE id = ?').run(state, input.runId)
  return publishSpaceExchange(instance.services.db, instance.env, input)
}

test('space API creates private default/custom archives, rejects unsafe paths and locks used spaces', async (t) => {
  const { root, instance, first } = await fixture(t)
  const { app, env, services } = instance
  const create = (exchangeParentDir?: string) => app.inject({
    method: 'POST', url: '/api/v1/spaces',
    payload: { name: 'Space', projectIds: [first.id], exchangeParentDir },
  })
  const response = await create()
  assert.equal(response.statusCode, 201, response.body)
  const space: Space = response.json().data.space
  const defaultDir = path.join(env.dataDir, 'spaces', space.id, 'exchange')
  assert.equal(space.exchangeDir, defaultDir)
  assert.equal(space.exchangeParentDir, undefined)
  assert.equal(fs.statSync(defaultDir).isDirectory(), true)

  const parent = path.join(root, 'custom parent')
  const second: Space = (await create(parent)).json().data.space
  assert.equal(second.exchangeDir, path.join(parent, second.id, 'exchange'))
  assert.equal(second.exchangeParentDir, parent)
  const patch = (exchangeParentDir: string) => app.inject({
    method: 'PATCH', url: `/api/v1/spaces/${space.id}`, payload: { exchangeParentDir },
  })
  const custom = (await patch(parent)).json().data.space
  assert.equal(custom.exchangeDir, path.join(parent, space.id, 'exchange'))
  assert.notEqual(custom.exchangeDir, second.exchangeDir)
  assert.equal(services.spaces.get(space.id).exchangeParentDir, parent)
  assert.equal((await patch('')).json().data.space.exchangeDir, defaultDir)

  const link = path.join(root, 'link')
  fs.symlinkSync(parent, link, 'junction')
  for (const invalid of [
    'relative', `${root}${path.sep}..${path.sep}unsafe`, link, path.join(link, 'missing'),
    first.path, path.join(first.path, 'inside'), env.worktreesRoot, path.join(first.worktreeRoot, 'child'),
    path.join(second.exchangeDir!, 'nested'),
  ]) {
    const rejected = await create(invalid)
    assert.equal(rejected.statusCode, 400, `${invalid}: ${rejected.body}`)
    assert.equal(rejected.json().error.code, 'PATH_NOT_ALLOWED')
  }
  assert.ok(!fs.existsSync(path.join(first.path, 'inside')))
  services.spaces.createTask(space.id, { name: 'Task', brief: 'No moves' })
  assert.equal((await patch(parent)).statusCode, 409)
  assert.equal((await patch('')).statusCode, 200)
  assert.equal(services.spaces.update(space.id, { name: 'Renamed' }).exchangeDir, defaultDir)
  const existing = path.join(second.exchangeDir!, 'operator.txt')
  fs.writeFileSync(existing, 'unmanaged')
  assert.throws(() => services.spaces.update(second.id, { exchangeParentDir: '' }), { statusCode: 409 })
  assert.equal(fs.readFileSync(existing, 'utf8'), 'unmanaged')
})

test('a v13 space acquires the default archive without rewriting its timestamps or history', async (t) => {
  const root = makeTempDir('relay-exchange-legacy-')
  const db = new RelayDatabase(path.join(root, 'data', 'relay.db'))
  try {
    db.exec(`
      DROP TABLE space_exchange_files;
      ALTER TABLE runs DROP COLUMN exchange_baseline_json;
      ALTER TABLE spaces DROP COLUMN exchange_dir;
      INSERT INTO spaces(id, code, name, name_en, created_at, updated_at)
      VALUES ('SPC-OLD', 'SPC-OLD', 'Legacy', 'Legacy', 'old', 'unchanged');
      PRAGMA user_version = 13;
    `)
  } finally {
    db.close()
  }
  const instance = await createTestApp(root)
  t.after(() => instance.close())
  const expected = path.join(instance.env.dataDir, 'spaces', 'SPC-OLD', 'exchange')
  const [legacy] = instance.services.spaces.list()
  assert.equal(legacy?.exchangeDir, expected)
  assert.equal(legacy?.updatedAt, 'unchanged')
  assert.equal(fs.statSync(expected).isDirectory(), true)
  assert.equal(instance.services.db.prepare('SELECT exchange_dir FROM spaces').get()?.exchange_dir, expected)
  assert.equal(instance.services.spaces.get('SPC-OLD').exchangeDir, expected)
})

test('trusted runtime roots are canonicalized but an exchange parent alias is still rejected', async (t) => {
  const root = makeTempDir('relay-exchange-roots-')
  const real = path.join(root, 'private')
  const alias = path.join(root, 'alias')
  fs.mkdirSync(real)
  fs.symlinkSync(real, alias, 'junction')
  const instance = await createTestApp(root, { dataDir: path.join(alias, 'data') })
  t.after(() => instance.close())
  const { projects, spaces } = instance.services
  const project = await projects.register({
    code: 'TEST', name: 'Test', path: createTempGitRepo(root, 'repo'), allowedHarnesses: ['PI'],
  })
  const spec = { name: 'Test', projectIds: [project.id] }
  const space = spaces.create(spec)
  assert.equal(space.exchangeDir, path.join(real, 'data', 'spaces', space.id, 'exchange'))
  assert.throws(() => spaces.create({ ...spec, exchangeParentDir: alias }), { code: 'PATH_NOT_ALLOWED' })
})

test('default ignored data directory works when Relay manages its own source checkout', async (t) => {
  const root = makeTempDir('relay-exchange-self-')
  const repo = createTempGitRepo(root, 'self')
  fs.writeFileSync(path.join(repo, '.gitignore'), '/backend/data/\n')
  const dataDir = path.join(repo, 'backend', 'data')
  const instance = await createTestApp(root, { dataDir, worktreesRoot: path.join(root, 'worktrees') })
  t.after(() => instance.close())
  const { projects, spaces } = instance.services
  const project = await projects.register({ code: 'SELF', name: 'Self', path: repo, allowedHarnesses: ['PI'] })
  const spec = { name: 'Self', projectIds: [project.id] }
  const space = spaces.create(spec)
  assert.equal(space.exchangeDir, path.join(dataDir, 'spaces', space.id, 'exchange'))
  assert.throws(() => spaces.create({ ...spec, exchangeParentDir: path.join(repo, 'other') }), { code: 'PATH_NOT_ALLOWED' })
})

test('publish, list, preview and refresh independent repository files scoped to a task and space', async (t) => {
  const { root, instance, first, register } = await fixture(t)
  const { app, env, services: { db, spaces } } = instance
  const second = await register('WEB')
  const spec = { name: 'Tests', projectIds: [first.id, second.id], exchangeParentDir: path.join(root, 'archives') }
  const space = spaces.create(spec)
  const otherSpace = spaces.create(spec)
  const task = spaces.createTask(space.id, { name: 'One', brief: 'Contracts' })
  const otherTask = spaces.createTask(space.id, { name: 'Two', brief: 'Isolated' })
  const ask = spaces.createTask(space.id, { name: 'Question', brief: 'No folder', intent: 'ask' })
  const failed = await turn(instance, task.id, first)
  assert.equal(prepareSpaceExchange(db, env, { ...failed, missionId: ask.id, worktree: '' }), null)
  const initial = prepareSpaceExchange(db, env, failed)
  assert.deepEqual(initial, { publishDir: '.relay/share', readDir: '.relay/shared', files: [] })
  const share = path.join(failed.worktree, initial.publishDir)
  fs.writeFileSync(path.join(share, 'stale.md'), 'from a failed run')
  assert.deepEqual(finish(instance, failed, 'failed'), [])

  const writer = await turn(instance, task.id, first)
  prepareSpaceExchange(db, env, writer)
  const name = '接口 v1.md'
  const text = '## Contract\n您好\n'
  fs.writeFileSync(path.join(share, name), text)
  const published = finish(instance, writer)
  assert.equal(published.length, 1)
  assert.deepEqual(published[0], {
    name, sizeBytes: Buffer.byteLength(text), projectId: first.id, projectCode: first.code,
    missionId: task.id, runId: writer.runId, updatedAt: published[0]!.updatedAt,
  })
  assert.deepEqual(publishSpaceExchange(db, env, writer), [])
  const archive = path.join(space.exchangeDir!, task.id, first.id)
  fs.writeFileSync(path.join(archive, 'not-published.txt'), 'user file')
  const base = `/api/v1/spaces/${space.id}/tasks/${task.id}/exchange`
  const get = (url: string) => app.inject({ method: 'GET', url })
  assert.deepEqual((await get(base)).json().data.items, published)
  const preview = `${base}/${first.id}/${encodeURIComponent(name)}`
  assert.deepEqual((await get(preview)).json().data, { file: published[0], content: text })
  for (const invalid of [
    preview.replace(task.id, otherTask.id), preview.replace(first.id, second.id),
    preview.replace(space.id, otherSpace.id), `${base}/${first.id}/not-published.txt`,
    `${base}/${first.id}/..%2Fcontrol-plane.json`, `${base}/${first.id}/..%5Ccontext.json`,
  ]) assert.equal((await get(invalid)).statusCode, 404, invalid)
  assert.equal((await get(base.replace(space.id, otherSpace.id))).statusCode, 404)
  assert.deepEqual(spaces.listExchangeFiles(space.id, otherTask.id), [])
  const isolated = await turn(instance, otherTask.id, second)
  assert.deepEqual(prepareSpaceExchange(db, env, isolated)?.files, [])
  assert.throws(() => prepareSpaceExchange(db, env, { ...writer, worktree: isolated.worktree }), { code: 'PATH_NOT_ALLOWED' })
  assert.throws(() => publishSpaceExchange(db, env, { ...writer, projectId: second.id }), { code: 'PATH_NOT_ALLOWED' })

  const receiver = await turn(instance, task.id, second)
  const copy = prepareSpaceExchange(db, env, receiver)!
  assert.deepEqual(copy.files, [{ ...published[0], path: `.relay/shared/${first.id}/${name}` }])
  const local = path.join(receiver.worktree, copy.files[0]!.path)
  assert.equal(fs.readFileSync(local, 'utf8'), text)
  assert.equal(fs.statSync(local).mode & 0o222, 0)
  assert.equal(fs.statSync(local).nlink, 1)
  assert.ok(!fs.existsSync(path.join(second.path, '.relay')))
  fs.writeFileSync(path.join(receiver.worktree, copy.publishDir, name), 'different repository')
  assert.equal(finish(instance, receiver).length, 1)
  assert.equal(spaces.listExchangeFiles(space.id, task.id).length, 2)
  assert.equal(spaces.readExchangeFile(space.id, task.id, second.id, name).content, 'different repository')

  const writer2 = await turn(instance, task.id, first)
  assert.deepEqual(prepareSpaceExchange(db, env, writer2)?.files.map((file) => file.projectId), [second.id])
  fs.writeFileSync(path.join(share, name), 'v2')
  assert.equal(finish(instance, writer2)[0]?.runId, writer2.runId)
  const receiver2 = await turn(instance, task.id, second)
  prepareSpaceExchange(db, env, receiver2)
  assert.equal(fs.readFileSync(local, 'utf8'), 'v2')
  assert.equal(fs.statSync(local).mode & 0o222, 0)
  fs.chmodSync(local, 0o600)
  fs.writeFileSync(local, 'edited locally')
  assert.equal((await get(preview)).json().data.content, 'v2')
  fs.writeFileSync(path.join(archive, name), 'unexpected external edit')
  assert.equal((await get(preview)).statusCode, 404)
})

test('publication allows only bounded flat UTF-8 data; hard links and control files are never exchanged', async (t) => {
  const { root, instance, first } = await fixture(t)
  const { env, services: { db, spaces } } = instance
  const space = spaces.create({ name: 'Limits', projectIds: [first.id] })
  const task = spaces.createTask(space.id, { name: 'Task', brief: 'Test limits' })
  const input = await turn(instance, task.id, first)
  const context = prepareSpaceExchange(db, env, input)!
  const share = path.join(input.worktree, context.publishDir)
  const secret = path.join(input.worktree, '.relay', 'control-plane.json')
  fs.writeFileSync(secret, '{"apiBase":"url","mcpUrl":"url","token":"sensitive"}')
  fs.linkSync(secret, path.join(share, 'linked.json'))
  fs.copyFileSync(secret, path.join(share, 'renamed.json'))
  fs.writeFileSync(path.join(input.worktree, 'unrelated.md'), 'outside')
  fs.mkdirSync(path.join(share, 'nested'))
  fs.writeFileSync(path.join(share, 'nested', 'child.txt'), 'nested')
  fs.symlinkSync(first.path, path.join(share, 'outside'), 'junction')
  for (const name of ['control-plane.json', 'context.json', 'prompt.md', 'outbox.json', '.secret.txt', 'unsafe.js']) {
    fs.writeFileSync(path.join(share, name), 'never publish')
  }
  fs.writeFileSync(path.join(share, 'binary.txt'), 'abc\0xyz')
  fs.writeFileSync(path.join(share, 'malformed.md'), Buffer.from([0xff, 0xfe, 0x41]))
  fs.writeFileSync(path.join(share, 'oversized.txt'), 'x'.repeat(65537))
  fs.writeFileSync(path.join(share, `${'a'.repeat(100)}.md`), 'not route-addressable')
  fs.writeFileSync(path.join(share, 'allowed.txt'), 'x'.repeat(65536))
  assert.deepEqual(finish(instance, input).map((file) => file.name), ['allowed.txt'])
  const archive = path.join(space.exchangeDir!, task.id, first.id)
  assert.deepEqual(fs.readdirSync(archive), ['allowed.txt'])

  const next = await turn(instance, task.id, first)
  prepareSpaceExchange(db, env, next)
  for (let i = 0; i < 18; i++) fs.writeFileSync(path.join(share, `more-${i}.yaml`), 'ok')
  assert.equal(finish(instance, next).length, 15)
  assert.equal(spaces.listExchangeFiles(space.id, task.id).length, 16)
  fs.linkSync(path.join(archive, 'allowed.txt'), path.join(root, 'archive-hardlink.txt'))
  assert.throws(() => spaces.readExchangeFile(space.id, task.id, first.id, 'allowed.txt'), { statusCode: 404 })
  assert.equal(spaces.listExchangeFiles(space.id, task.id).length, 15)
})

test('worktree and destination junctions are rejected; later project registration cannot overlap an archive', async (t) => {
  const { root, instance, first } = await fixture(t)
  const { env, services: { db, spaces, projects } } = instance
  const space = spaces.create({ name: 'Links', projectIds: [first.id] })
  const outside = path.join(root, 'outside')
  fs.mkdirSync(outside)
  for (const subdir of ['.relay', '.relay/share', '.relay/shared']) {
    const task = spaces.createTask(space.id, { name: subdir, brief: 'Do not follow' })
    const input = await turn(instance, task.id, first)
    const link = path.join(input.worktree, subdir)
    fs.mkdirSync(path.dirname(link), { recursive: true })
    fs.symlinkSync(outside, link, 'junction')
    assert.throws(() => prepareSpaceExchange(db, env, input), { code: 'PATH_NOT_ALLOWED' })
  }
  const task = spaces.createTask(space.id, { name: 'Archive', brief: 'Guard the archive as well' })
  const input = await turn(instance, task.id, first)
  prepareSpaceExchange(db, env, input)
  fs.writeFileSync(path.join(input.worktree, '.relay/share/file.json'), '{}')
  fs.symlinkSync(outside, path.join(space.exchangeDir!, task.id), 'junction')
  assert.throws(() => finish(instance, input), { code: 'PATH_NOT_ALLOWED' })
  assert.deepEqual(fs.readdirSync(outside), [])
  const nested = await projects.register({
    code: 'NESTED', name: 'Nested', allowedHarnesses: ['PI'], path: createTempGitRepo(space.exchangeDir!, 'nested'),
  })
  assert.throws(() => spaces.listExchangeFiles(space.id, task.id), { code: 'PATH_NOT_ALLOWED' })
  assert.throws(() => spaces.update(space.id, { projectIds: [first.id, nested.id] }), { code: 'PATH_NOT_ALLOWED' })
  assert.throws(() => spaces.createTask(space.id, { name: 'Invalid', brief: 'Stop here' }), { code: 'PATH_NOT_ALLOWED' })
  assert.deepEqual(spaces.get(space.id).projectIds, [first.id])
})
