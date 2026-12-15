import { isUtf8 } from 'node:buffer'
import { spawnSync } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'
import type { RelayDatabase } from './db.js'
import type { RuntimeEnvironment } from './env.js'
import { ApiError, notFound } from './errors.js'
import type { SpaceExchangeFile } from './types.js'
import { isInside, nowIso, parseJson, sha256 } from './util.js'

const MAX_BYTES = 64 * 1024
const MAX_FILES = 16
const MAX_ENTRIES = 128
const PUBLISH_DIR = '.relay/share'
const READ_DIR = '.relay/shared'
const DEVICE = /^(?:con|prn|aux|nul|com[1-9¹²³]|lpt[1-9¹²³]) *(?:\.|$)/i
const CONTROL_FILE = /^(?:control-plane\.json|context\.json|outbox\.json|prompt\.md|skill\.md)$/i

export interface SpaceExchangeTurn {
  missionId: string
  projectId: string
  runId: string
  worktree: string
}

export interface PreparedSpaceExchange {
  publishDir: typeof PUBLISH_DIR
  readDir: typeof READ_DIR
  files: Array<SpaceExchangeFile & { path: string }>
}

function unsafePath(): ApiError {
  return new ApiError(400, 'PATH_NOT_ALLOWED',
    '交换目录必须使用独立的本地绝对路径，不能与仓库或 Worktree 重叠，也不能含链接。',
    'Use a dedicated absolute local exchange path without links or repository/worktree overlap.')
}

function exchangeIo<T>(operation: () => T): T {
  try {
    return operation()
  } catch (error) {
    if (error instanceof ApiError) throw error
    if ((error as NodeJS.ErrnoException).syscall) throw unsafePath()
    throw error
  }
}

function safeId(id: string): string {
  if (!/^[a-z0-9][a-z0-9_-]{0,95}$/i.test(id) || DEVICE.test(id)) throw unsafePath()
  return id
}

function validName(name: string): boolean {
  // Keep every published name addressable as one Fastify route parameter.
  return name.length <= 100 && Buffer.byteLength(name) <= 160 && !name.includes('..') &&
    !DEVICE.test(name) && !CONTROL_FILE.test(name) &&
    /^[\p{L}\p{N}_-][\p{L}\p{N}\p{M} ._-]*\.(md|txt|json|csv|ya?ml)$/iu.test(name)
}

function samePath(a: string, b: string): boolean {
  return path.relative(a, b) === ''
}

function overlaps(a: string, b: string): boolean {
  return isInside(a, b) || isInside(b, a)
}

// Walk every component, including dangling links and Windows junctions. Never
// use recursive mkdir, which could follow an existing link before validation.
function directory(dir: string, create = false): boolean {
  if (!path.isAbsolute(dir)) throw unsafePath()
  const root = path.parse(dir).root
  let cursor = root
  for (const component of dir.slice(root.length).split(path.sep)) {
    if (!component) continue
    if (component === '.' || component === '..') throw unsafePath()
    const parent = cursor
    cursor = path.join(parent, component)
    let stat = fs.lstatSync(cursor, { throwIfNoEntry: false })
    if (!stat) {
      if (!samePath(fs.realpathSync.native(parent), parent)) throw unsafePath()
      if (!create) return false
      fs.mkdirSync(cursor, { mode: 0o700 })
      stat = fs.lstatSync(cursor)
    }
    if (stat.isSymbolicLink() || !stat.isDirectory()) throw unsafePath()
  }
  if (!samePath(fs.realpathSync.native(dir), dir)) throw unsafePath()
  return true
}

// The application already created these trusted roots. Resolve them once so
// platform aliases (e.g. macOS /var -> /private/var) are not mistaken for a
// link inside an archive. Never canonicalize a user-supplied exchange parent.
const rootsByEnvironment = new WeakMap<RuntimeEnvironment, { dataDir: string; worktreesRoot: string }>()
function environmentRoots(env: RuntimeEnvironment) {
  let roots = rootsByEnvironment.get(env)
  if (!roots) {
    roots = { dataDir: fs.realpathSync.native(env.dataDir), worktreesRoot: fs.realpathSync.native(env.worktreesRoot) }
    rootsByEnvironment.set(env, roots)
  }
  return roots
}

function archivePath(env: RuntimeEnvironment, spaceId: string, parent?: string): string {
  const defaultParent = path.join(environmentRoots(env).dataDir, 'spaces')
  const base = parent?.trim() || defaultParent
  if (!path.isAbsolute(base) || /[\x00-\x1f]/.test(base) ||
      (process.platform === 'win32' && !/^[a-z]:[\\/]/i.test(base))) throw unsafePath()
  const parts = base.slice(path.parse(base).root.length).split(/[\\/]/)
  const isDefault = samePath(base, defaultParent)
  if (parts.some((part) => part === '..' || /^\.git$/i.test(part) || (!isDefault && /^\.relay$/i.test(part)) ||
      (process.platform === 'win32' && (DEVICE.test(part) || /[:*?"<>|]|[. ]$/.test(part))))) throw unsafePath()
  return path.resolve(base, safeId(spaceId), 'exchange')
}

function checkArchive(db: RelayDatabase, env: RuntimeEnvironment, spaceId: string, dir: string): boolean {
  const exclusive = path.dirname(dir)
  if (!samePath(dir, archivePath(env, spaceId, path.dirname(exclusive)))) throw unsafePath()
  const exists = directory(dir)
  const projects = db.prepare('SELECT path, worktree_root FROM projects').all() as Array<{
    path: string; worktree_root: string
  }>
  const config = db.prepare("SELECT value_json FROM platform_config WHERE key = 'platform'")
    .get() as { value_json: string } | undefined
  const worktreeRoot = parseJson<{ worktreeRoot?: string }>(config?.value_json, {}).worktreeRoot
  const { dataDir, worktreesRoot } = environmentRoots(env)
  const roots = [worktreesRoot, worktreeRoot, ...projects.map((project) => project.worktree_root)]
  if (roots.some((root) => root && overlaps(root, exclusive))) throw unsafePath()

  // Also recognize unregistered repositories and linked worktrees. A source
  // checkout of Relay may itself host the default, Git-ignored backend/data.
  const repos = new Set(projects.map((project) => project.path))
  for (let cursor = exclusive; cursor !== path.dirname(cursor); cursor = path.dirname(cursor)) {
    if (fs.lstatSync(path.join(cursor, '.git'), { throwIfNoEntry: false })) repos.add(cursor)
  }
  for (const repo of repos) {
    if (!overlaps(repo, exclusive)) continue
    if (samePath(dir, archivePath(env, spaceId)) && isInside(repo, dataDir) &&
        fs.lstatSync(path.join(repo, '.git'), { throwIfNoEntry: false })?.isDirectory() &&
        spawnSync('git', ['check-ignore', '--quiet', '--', path.relative(repo, dataDir)],
          { cwd: repo, stdio: 'ignore', windowsHide: true, timeout: 2_000 }).status === 0) continue
    throw unsafePath()
  }
  return exists
}

// A repository can be registered or its worktree root changed after space
// creation. Recheck before adding projects or starting a new task.
export function ensureSpaceExchange(
  db: RelayDatabase, env: RuntimeEnvironment, spaceId: string, dir: string,
): void {
  exchangeIo(() => {
    if (!checkArchive(db, env, spaceId, dir)) directory(dir, true)
  })
}

function nonempty(dir: string): boolean {
  if (!directory(dir)) return false
  const entries = fs.opendirSync(dir)
  try { return entries.readSync() !== null } finally { entries.closeSync() }
}

/** Only unused spaces may be repointed. Never copy, move or delete an old archive. */
export function configureSpaceExchange(
  db: RelayDatabase, env: RuntimeEnvironment, spaceId: string, parent?: string, previous?: string,
): string {
  return exchangeIo(() => {
    const dir = archivePath(env, spaceId, parent)
    if (previous !== undefined) {
      const old = previous || archivePath(env, spaceId)
      if (samePath(old, dir)) {
        ensureSpaceExchange(db, env, spaceId, old)
        return old
      }
      if (db.prepare('SELECT 1 FROM missions WHERE space_id = ? LIMIT 1').get(spaceId) || nonempty(old)) {
        throw new ApiError(409, 'RESOURCE_IN_USE',
          '空间已有任务或交换资料，不能更改交换目录。',
          'Cannot change the exchange directory of a space with tasks or files.')
      }
    }
    const exists = checkArchive(db, env, spaceId, dir)
    const archives = db.prepare('SELECT id, exchange_dir FROM spaces')
      .all() as Array<{ id: string; exchange_dir: string }>
    for (const other of archives) {
      const reserved = other.exchange_dir || archivePath(env, other.id)
      if (overlaps(path.dirname(reserved), path.dirname(dir))) throw unsafePath()
    }
    if (exists && nonempty(dir)) throw unsafePath()
    if (!exists) directory(dir, true)
    return dir
  })
}

export function spaceExchangeLocation(
  db: RelayDatabase, env: RuntimeEnvironment, spaceId: string, stored: string,
): { exchangeDir: string; exchangeParentDir?: string } {
  let exchangeDir = stored
  if (!exchangeDir) {
    exchangeDir = archivePath(env, spaceId)
    ensureSpaceExchange(db, env, spaceId, exchangeDir)
    const updated = db.prepare("UPDATE spaces SET exchange_dir = ? WHERE id = ? AND exchange_dir = ''")
      .run(exchangeDir, spaceId)
    if (!updated.changes) {
      const current = db.prepare('SELECT exchange_dir FROM spaces WHERE id = ?').get(spaceId)
      if (!current) throw notFound('协作空间', spaceId)
      exchangeDir = String(current.exchange_dir)
    }
  }
  return samePath(exchangeDir, archivePath(env, spaceId))
    ? { exchangeDir }
    : { exchangeDir, exchangeParentDir: path.dirname(path.dirname(exchangeDir)) }
}

interface ExchangeTask {
  missionId: string
  dir: string
  projects: Set<string>
}

function taskArchive(
  db: RelayDatabase, env: RuntimeEnvironment, missionId: string, spaceId?: string,
): ExchangeTask | null {
  const row = db.prepare(`
    SELECT s.id, s.exchange_dir, m.project_ids_json, m.intent, m.phase, m.status
    FROM missions m JOIN spaces s ON s.id = m.space_id WHERE m.id = ?
  `).get(missionId) as {
    id: string; exchange_dir: string; project_ids_json: string; intent: string; phase: string; status: string
  } | undefined
  if (spaceId !== undefined) {
    if (!row || row.id !== spaceId) throw notFound('空间任务', missionId)
  }
  if (!row || row.intent === 'ask' ||
      (spaceId === undefined && (row.phase === 'canceled' || row.status === 'canceled'))) return null
  const { exchangeDir } = spaceExchangeLocation(db, env, row.id, row.exchange_dir)
  checkArchive(db, env, row.id, exchangeDir)
  return {
    missionId,
    dir: path.join(exchangeDir, safeId(missionId)),
    // The mission's roster is a snapshot. Changes to the space affect new tasks only.
    projects: new Set(parseJson<string[]>(row.project_ids_json, [])),
  }
}

function turnArchive(db: RelayDatabase, env: RuntimeEnvironment, input: SpaceExchangeTurn) {
  const task = taskArchive(db, env, input.missionId)
  if (!task) return null
  const run = db.prepare(`
    SELECT r.worktree, r.state, r.exchange_baseline_json, p.worktree_root, p.path, p.code
    FROM runs r JOIN projects p ON p.id = r.project_id
    WHERE r.id = ? AND r.mission_id = ? AND r.project_id = ?
  `).get(input.runId, input.missionId, input.projectId) as {
    worktree: string; worktree_root: string; state: string; exchange_baseline_json: string | null
    path: string; code: string
  } | undefined
  const worktree = input.worktree
  if (!run || !task.projects.has(safeId(input.projectId)) || !run.worktree ||
      !samePath(run.worktree, worktree) || !isInside(run.worktree_root, worktree) ||
      samePath(run.worktree_root, worktree) || overlaps(run.path, worktree) ||
      overlaps(task.dir, worktree) || !directory(worktree)) throw unsafePath()
  return { task, run, share: path.join(worktree, PUBLISH_DIR) }
}

// Only a single-link ordinary file may cross the boundary. Check the open
// handle too, and bound the actual read even if the file grows after lstat.
function readText(file: string): string | undefined {
  const stat = fs.lstatSync(file, { throwIfNoEntry: false })
  if (!stat?.isFile() || stat.nlink !== 1 || stat.size > MAX_BYTES) return undefined
  const { O_RDONLY, O_NOFOLLOW, O_NONBLOCK } = fs.constants
  const fd = fs.openSync(file, O_RDONLY | O_NOFOLLOW | O_NONBLOCK)
  try {
    const opened = fs.fstatSync(fd)
    if (opened.dev !== stat.dev || opened.ino !== stat.ino || opened.nlink !== 1 ||
        !opened.isFile() || !samePath(file, fs.realpathSync.native(file))) return undefined
    const data = Buffer.alloc(stat.size + 1)
    const length = fs.readSync(fd, data, 0, data.length, 0)
    if (length !== stat.size || !isUtf8(data.subarray(0, length))) return undefined
    const text = data.toString('utf8', 0, length)
    return /[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/.test(text) ? undefined : text
  } finally {
    fs.closeSync(fd)
  }
}

function* drafts(share: string, env: RuntimeEnvironment) {
  const names: string[] = []
  const dir = fs.opendirSync(share)
  try {
    for (let count = 0; ; count++) {
      const entry = dir.readSync()
      if (!entry) break
      if (count >= MAX_ENTRIES) {
        throw new ApiError(400, 'VALIDATION_ERROR', '交换暂存区条目过多。', 'Too many entries in .relay/share.')
      }
      if (entry.isFile() && validName(entry.name)) names.push(entry.name)
    }
  } finally {
    dir.closeSync()
  }
  for (const name of names.sort()) {
    const text = readText(path.join(share, name))
    if (text === undefined || (env.authToken && text.includes(env.authToken)) ||
        (text.includes('"apiBase"') && text.includes('"mcpUrl"'))) continue
    yield { name, text, checksum: sha256(text) }
  }
}

// Materialize independent files, never a symlink or hard link to an archive.
// A rename replaces a file rather than opening an existing destination for write.
function installText(file: string, text: string, readOnly: boolean, priorChecksum?: string): void {
  const stat = fs.lstatSync(file, { throwIfNoEntry: false })
  if (stat) {
    const existing = readText(file)
    if (existing === undefined || (!readOnly && sha256(existing) !== priorChecksum)) throw unsafePath()
    if (readOnly && existing === text && !(stat.mode & 0o222)) return
  }
  const temp = path.join(path.dirname(file), `.${randomUUID()}.tmp`)
  fs.writeFileSync(temp, text, { flag: 'wx', mode: readOnly ? 0o444 : 0o600 })
  try {
    // Windows refuses to rename over a read-only file. Only unlink a validated
    // local replica; the managed archive is replaced atomically on all systems.
    if (stat && readOnly && process.platform === 'win32') fs.unlinkSync(file)
    fs.renameSync(temp, file)
  } catch (error) {
    fs.unlinkSync(temp)
    throw error
  }
}

type Published = SpaceExchangeFile & { checksum: string }

function publications(db: RelayDatabase, task: ExchangeTask): Published[] {
  const rows = db.prepare(`
    SELECT f.mission_id AS missionId, f.project_id AS projectId, p.code AS projectCode,
           f.run_id AS runId, f.name, f.size_bytes AS sizeBytes, f.updated_at AS updatedAt, f.checksum
    FROM space_exchange_files f JOIN projects p ON p.id = f.project_id
    WHERE f.mission_id = ? ORDER BY f.project_id, f.name
  `).all(task.missionId) as unknown as Published[]
  return rows.filter((row) => task.projects.has(row.projectId) && validName(row.name))
}

// The DB is the publication allowlist. Unrelated files in a custom directory
// are never discovered, previewed or sent to agents, even if their names fit.
function publishedText(task: ExchangeTask, row: Published): string | undefined {
  const dir = path.join(task.dir, safeId(row.projectId))
  if (!directory(dir)) return undefined
  const text = readText(path.join(dir, row.name))
  return text !== undefined && sha256(text) === row.checksum ? text : undefined
}

function metadata({ checksum: _checksum, ...file }: Published): SpaceExchangeFile {
  return file
}

export function listSpaceExchange(
  db: RelayDatabase, env: RuntimeEnvironment, spaceId: string, missionId: string,
): SpaceExchangeFile[] {
  return exchangeIo(() => {
    const task = taskArchive(db, env, missionId, spaceId)
    if (!task) return []
    return publications(db, task).filter((row) => publishedText(task, row) !== undefined).map(metadata)
  })
}

export function readSpaceExchange(
  db: RelayDatabase, env: RuntimeEnvironment, spaceId: string, missionId: string, projectId: string, name: string,
): { file: SpaceExchangeFile; content: string } {
  return exchangeIo(() => {
    const task = taskArchive(db, env, missionId, spaceId)
    const row = task && publications(db, task).find((item) => item.projectId === projectId && item.name === name)
    if (!task || !row) throw notFound('交换文件', name)
    const content = publishedText(task, row)
    if (content === undefined) throw notFound('交换文件', name)
    return { file: metadata(row), content }
  })
}

/** Call before launching the agent. All returned paths are relative to its original worktree. */
export function prepareSpaceExchange(
  db: RelayDatabase, env: RuntimeEnvironment, input: SpaceExchangeTurn,
): PreparedSpaceExchange | null {
  return exchangeIo(() => {
    const turn = turnArchive(db, env, input)
    if (!turn) return null
    const { task, share, run } = turn
    // A retry may reuse the same run id. A failed prepare must not leave the
    // previous attempt's baseline eligible for publication.
    if (run.exchange_baseline_json !== null) {
      db.prepare('UPDATE runs SET exchange_baseline_json = NULL WHERE id = ?').run(input.runId)
    }
    directory(share, true)
    directory(path.join(input.worktree, READ_DIR), true)
    const baseline = Object.fromEntries(Array.from(drafts(share, env), (file) => [file.name, file.checksum]))
    const files: PreparedSpaceExchange['files'] = []
    for (const row of publications(db, task)) {
      if (row.projectId === input.projectId) continue
      const content = publishedText(task, row)
      if (content === undefined) continue
      const relative = `${READ_DIR}/${row.projectId}/${row.name}`
      const target = path.join(input.worktree, relative)
      directory(path.dirname(target), true)
      installText(target, content, true)
      files.push({ ...metadata(row), path: relative })
    }
    db.prepare('UPDATE runs SET exchange_baseline_json = ? WHERE id = ?').run(JSON.stringify(baseline), input.runId)
    return { publishDir: PUBLISH_DIR, readDir: READ_DIR, files }
  })
}

/** Call once a successful run has exited, before scheduling downstream turns. */
export function publishSpaceExchange(
  db: RelayDatabase, env: RuntimeEnvironment, input: SpaceExchangeTurn,
): SpaceExchangeFile[] {
  return exchangeIo(() => {
    const turn = turnArchive(db, env, input)
    if (!turn || !['waiting', 'passed', 'completed'].includes(turn.run.state)) return []
    const { task, share, run } = turn
    const baseline = parseJson<Record<string, string> | null>(run.exchange_baseline_json, null)
    if (!baseline || !directory(share)) return []
    const owned = new Map(publications(db, task).filter((row) => row.projectId === input.projectId)
      .map((row) => [row.name.toLowerCase(), row]))
    const archive = path.join(task.dir, input.projectId)
    const published: SpaceExchangeFile[] = []
    for (const { name, checksum, text } of drafts(share, env)) {
      if (baseline[name] === checksum) continue
      const key = name.toLowerCase()
      const prior = owned.get(key)
      if (prior ? (prior.name !== name || prior.checksum === checksum) : owned.size >= MAX_FILES) continue
      directory(archive, true)
      installText(path.join(archive, name), text, false, prior?.checksum)
      const row: Published = {
        missionId: input.missionId, projectId: input.projectId, projectCode: run.code,
        runId: input.runId, name, sizeBytes: Buffer.byteLength(text), checksum, updatedAt: nowIso(),
      }
      db.prepare(`
        INSERT INTO space_exchange_files(mission_id, project_id, name, run_id, size_bytes, checksum, updated_at)
        VALUES (?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(mission_id, project_id, name) DO UPDATE SET
          run_id = excluded.run_id, size_bytes = excluded.size_bytes,
          checksum = excluded.checksum, updated_at = excluded.updated_at
      `).run(row.missionId, row.projectId, name, row.runId, row.sizeBytes, checksum, row.updatedAt)
      owned.set(key, row)
      published.push(metadata(row))
    }
    db.prepare('UPDATE runs SET exchange_baseline_json = NULL WHERE id = ?').run(input.runId)
    return published
  })
}
