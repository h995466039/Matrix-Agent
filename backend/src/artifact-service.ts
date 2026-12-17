import fs from 'node:fs'
import path from 'node:path'
import { createHash } from 'node:crypto'
import type { ArtifactItem, ArtifactKind, Harness } from './types.js'
import type { RelayDatabase } from './db.js'
import type { EventBus } from './events.js'
import type { RuntimeEnvironment } from './env.js'
import { ApiError } from './errors.js'
import { assertContained } from './util.js'
import { makeId, nowIso, safeFileName, sha256, sizeLabel } from './util.js'

export interface ArtifactRow {
  id: string
  run_id: string
  attempt: number | null
  mission_id: string
  project_code: string
  harness: Harness
  name: string
  title: string | null
  kind: ArtifactKind
  size_bytes: number
  checksum_sha256: string
  storage_path: string
  summary: string
  summary_en: string
  created_at: string
}

export interface ArtifactView extends ArtifactItem {
  sizeBytes: number
  downloadUrl: string
  previewTruncated?: boolean
  binary?: boolean
}

interface RunArtifactScope {
  runId: string
  attempt: number
  missionId: string
  projectCode: string
  projectId: string
  harness: Harness
}

function rowToItem(row: ArtifactRow, content = ''): ArtifactView {
  return {
    id: row.id,
    runId: row.run_id,
    ...(row.attempt != null ? { attempt: row.attempt } : {}),
    missionId: row.mission_id,
    projectCode: row.project_code,
    harness: row.harness,
    name: row.name,
    title: row.title ?? row.name,
    kind: row.kind,
    size: sizeLabel(Number(row.size_bytes)),
    createdAt: row.created_at,
    checksum: row.checksum_sha256,
    summary: row.summary,
    summaryEn: row.summary_en,
    content,
    sizeBytes: Number(row.size_bytes),
    downloadUrl: `/api/v1/artifacts/${row.id}/download`,
  }
}

async function hashFile(filePath: string): Promise<string> {
  return new Promise((resolve, reject) => {
    const hash = createHash('sha256')
    const input = fs.createReadStream(filePath)
    input.on('data', (chunk) => hash.update(chunk))
    input.once('error', reject)
    input.once('end', () => resolve(hash.digest('hex')))
  })
}

export class ArtifactService {
  constructor(
    private readonly db: RelayDatabase,
    private readonly events: EventBus,
    private readonly env: RuntimeEnvironment,
  ) {}

  createFromText(input: {
    runId: string
    name: string
    title?: string
    kind: ArtifactKind
    content: string
    summary: string
    summaryEn: string
  }): ArtifactView {
    return this.createFromBuffer({ ...input, content: Buffer.from(input.content, 'utf8') })
  }

  createFromBuffer(input: {
    runId: string
    name: string
    title?: string
    kind: ArtifactKind
    content: Buffer
    summary: string
    summaryEn: string
  }): ArtifactView {
    const scope = this.getScope(input.runId)
    const id = makeId('ART')
    const directory = path.join(this.env.artifactsDir, input.runId)
    fs.mkdirSync(directory, { recursive: true, mode: 0o700 })
    const fileName = `${id}-${safeFileName(input.name, `${input.kind}.txt`)}`
    const storagePath = path.resolve(directory, fileName)
    assertContained(this.env.artifactsDir, storagePath)
    fs.writeFileSync(storagePath, input.content, { mode: 0o600, flag: 'wx' })
    const checksum = sha256(input.content)
    return this.insertArtifact({ ...input, scope, id, storagePath, checksum, size: input.content.length })
  }

  async createFromFile(input: {
    runId: string
    name: string
    title?: string
    kind: ArtifactKind
    sourcePath: string
    summary: string
    summaryEn: string
    missingContent?: Buffer
  }): Promise<ArtifactView> {
    const scope = this.getScope(input.runId)
    const id = makeId('ART')
    const directory = path.join(this.env.artifactsDir, input.runId)
    fs.mkdirSync(directory, { recursive: true, mode: 0o700 })
    const fileName = `${id}-${safeFileName(input.name, `${input.kind}.txt`)}`
    const storagePath = path.resolve(directory, fileName)
    assertContained(this.env.artifactsDir, storagePath)
    if (fs.existsSync(input.sourcePath)) {
      await fs.promises.copyFile(input.sourcePath, storagePath, fs.constants.COPYFILE_EXCL)
      await fs.promises.chmod(storagePath, 0o600)
    } else {
      fs.writeFileSync(storagePath, input.missingContent ?? Buffer.alloc(0), {
        mode: 0o600,
        flag: 'wx',
      })
    }
    const checksum = await hashFile(storagePath)
    const size = fs.statSync(storagePath).size
    return this.insertArtifact({ ...input, scope, id, storagePath, checksum, size })
  }

  private insertArtifact(input: {
    runId: string
    name: string
    title?: string
    kind: ArtifactKind
    summary: string
    summaryEn: string
    scope: RunArtifactScope
    id: string
    storagePath: string
    checksum: string
    size: number
  }): ArtifactView {
    const createdAt = nowIso()
    this.db
      .prepare(
        `INSERT INTO artifacts(
          id, run_id, mission_id, project_code, harness, name, title, kind, size_bytes,
          checksum_sha256, storage_path, summary, summary_en, created_at, attempt
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        input.id,
        input.runId,
        input.scope.missionId,
        input.scope.projectCode,
        input.scope.harness,
        input.name,
        input.title ?? input.name,
        input.kind,
        input.size,
        input.checksum,
        input.storagePath,
        input.summary,
        input.summaryEn,
        createdAt,
        input.scope.attempt,
      )
    const row = this.db
      .prepare('SELECT * FROM artifacts WHERE id = ?')
      .get(input.id) as unknown as ArtifactRow
    const initialContent = input.kind === 'patch' || input.kind === 'log' ? '' : undefined
    const item = rowToItem(
      row,
      initialContent ?? truncatePreviewForResponse(row, input.kind === 'capsule' ? this.previewContents(input.id) : '', this.env.artifactPreviewBytes),
    )
    this.events.emit(
      'artifact.created',
      { artifact: rowToItem(row) },
      {
        runId: input.runId,
        missionId: input.scope.missionId,
        projectId: input.scope.projectId,
      },
    )
    return item
  }

  list(filters: {
    kind?: ArtifactKind
    projectCode?: string
    runId?: string
    missionId?: string
    q?: string
  }): { items: ArtifactView[]; total: number; kindCounts: Record<ArtifactKind, number> } {
    const clauses: string[] = []
    const parameters: (string | number)[] = []
    if (filters.kind) {
      clauses.push('kind = ?')
      parameters.push(filters.kind)
    }
    if (filters.projectCode) {
      clauses.push('project_code = ?')
      parameters.push(filters.projectCode)
    }
    if (filters.runId) {
      clauses.push('run_id = ?')
      parameters.push(filters.runId)
    }
    if (filters.missionId) {
      clauses.push('mission_id = ?')
      parameters.push(filters.missionId)
    }
    if (filters.q) {
      clauses.push(
        "(lower(name) LIKE ? OR lower(summary) LIKE ? OR lower(checksum_sha256) LIKE ? OR lower(run_id) LIKE ?)",
      )
      const query = `%${filters.q.toLowerCase()}%`
      parameters.push(query, query, query, query)
    }
    const where = clauses.length ? `WHERE ${clauses.join(' AND ')}` : ''
    const rows = this.db
      .prepare(`SELECT * FROM artifacts ${where} ORDER BY created_at DESC`)
      .all(...parameters) as unknown as ArtifactRow[]

    const countClauses = clauses.filter((clause) => !clause.startsWith('kind ='))
    const countParameters: (string | number)[] = []
    if (filters.projectCode) countParameters.push(filters.projectCode)
    if (filters.runId) countParameters.push(filters.runId)
    if (filters.missionId) countParameters.push(filters.missionId)
    if (filters.q) {
      const query = `%${filters.q.toLowerCase()}%`
      countParameters.push(query, query, query, query)
    }
    const countWhere = countClauses.length ? `WHERE ${countClauses.join(' AND ')}` : ''
    const countRows = this.db
      .prepare(`SELECT kind, COUNT(*) AS count FROM artifacts ${countWhere} GROUP BY kind`)
      .all(...countParameters) as Array<{ kind: ArtifactKind; count: number }>
    const kinds: ArtifactKind[] = [
      'patch',
      'test-report',
      'log',
      'contract',
      'capsule',
      'manifest',
      'handoff',
      'design',
    ]
    const kindCounts = Object.fromEntries(kinds.map((kind) => [kind, 0])) as Record<
      ArtifactKind,
      number
    >
    for (const row of countRows) kindCounts[row.kind] = Number(row.count)
    return {
      items: rows.map((row) => rowToItem(row, '')),
      total: rows.length,
      kindCounts,
    }
  }

  get(artifactId: string): ArtifactView {
    const row = this.db
      .prepare('SELECT * FROM artifacts WHERE id = ?')
      .get(artifactId) as unknown as ArtifactRow | undefined
    if (!row) throw new ApiError(404, 'RESOURCE_NOT_FOUND', '产物不存在。', 'Artifact was not found.', { artifactId })
    const preview = this.readPreview(row)
    return preview
  }

  listForRun(runId: string): ArtifactView[] {
    return this.listForRuns([runId])
  }

  listForRuns(runIds: readonly string[]): ArtifactView[] {
    if (!runIds.length) return []
    const rows = this.db
      .prepare(`SELECT artifacts.* FROM artifacts JOIN runs ON runs.id = artifacts.run_id AND runs.attempt = artifacts.attempt
        WHERE artifacts.run_id IN (${runIds.map(() => '?').join(',')})
        ORDER BY artifacts.run_id, artifacts.created_at, artifacts.rowid`)
      .all(...runIds) as unknown as ArtifactRow[]
    return rows.map((row) => rowToItem(row, ''))
  }

  row(artifactId: string): ArtifactRow | undefined {
    return this.db
      .prepare('SELECT * FROM artifacts WHERE id = ?')
      .get(artifactId) as unknown as ArtifactRow | undefined
  }

  downloadInfo(artifactId: string): {
    row: ArtifactRow
    realPath: string
    fileName: string
    contentType: string
  } {
    const row = this.row(artifactId)
    if (!row) throw new ApiError(404, 'RESOURCE_NOT_FOUND', '产物不存在。', 'Artifact was not found.', { artifactId })
    let realPath: string
    try {
      realPath = fs.realpathSync.native(row.storage_path)
    } catch {
      throw new ApiError(
        404,
        'RESOURCE_NOT_FOUND',
        '产物文件已丢失。',
        'The artifact file is missing.',
        { artifactId },
      )
    }
    const artifactRoot = fs.realpathSync.native(this.env.artifactsDir)
    assertContained(artifactRoot, realPath, 'Artifact path escapes the artifact root.')
    const fileName = safeFileName(row.name)
    const extension = path.extname(fileName).toLowerCase()
    const contentType =
      extension === '.json'
        ? 'application/json; charset=utf-8'
        : extension === '.md' || extension === '.patch' || extension === '.log' || extension === '.txt'
          ? 'text/plain; charset=utf-8'
          : 'application/octet-stream'
    return { row, realPath, fileName, contentType }
  }

  private readPreview(row: ArtifactRow): ArtifactView {
    const base = rowToItem(row, '')
    let realPath: string
    try {
      realPath = fs.realpathSync.native(row.storage_path)
    } catch {
      return { ...base, previewTruncated: false }
    }
    const artifactRoot = fs.realpathSync.native(this.env.artifactsDir)
    try {
      assertContained(artifactRoot, realPath, 'Artifact path escapes the artifact root.')
    } catch {
      throw new ApiError(
        403,
        'ARTIFACT_NOT_READABLE',
        '产物路径不安全。',
        'The artifact path is not safe to read.',
        { artifactId: row.id },
      )
    }
    const stat = fs.statSync(realPath)
    const max = this.env.artifactPreviewBytes
    const length = Math.min(stat.size, max)
    const buffer = Buffer.alloc(length)
    const fd = fs.openSync(realPath, 'r')
    try {
      fs.readSync(fd, buffer, 0, length, 0)
    } finally {
      fs.closeSync(fd)
    }
    if (buffer.includes(0)) return { ...base, content: '', binary: true }
    return {
      ...base,
      content: buffer.toString('utf8'),
      ...(stat.size > max ? { previewTruncated: true } : {}),
    }
  }

  private getScope(runId: string): RunArtifactScope {
    const row = this.db
      .prepare(
        `SELECT runs.id, runs.mission_id, runs.project_id, runs.harness, runs.attempt, projects.code AS project_code
         FROM runs JOIN projects ON projects.id = runs.project_id WHERE runs.id = ?`,
      )
      .get(runId) as
      | {
          id: string
          mission_id: string
          project_id: string
          attempt: number
          harness: Harness
          project_code: string
        }
      | undefined
    if (!row) {
      throw new ApiError(404, 'RESOURCE_NOT_FOUND', '运行不存在。', 'Run was not found.', { runId })
    }
    return {
      runId,
      attempt: row.attempt,
      missionId: row.mission_id,
      projectId: row.project_id,
      projectCode: row.project_code,
      harness: row.harness,
    }
  }

  private previewContents(artifactId: string): string {
    try {
      const row = this.row(artifactId)
      if (!row) return ''
      return this.readPreview(row).content
    } catch {
      return ''
    }
  }
}

function truncatePreviewForResponse(row: ArtifactRow, content: string, maxBytes: number): string {
  if (Buffer.byteLength(content, 'utf8') <= maxBytes) return content
  return Buffer.from(content, 'utf8').subarray(0, maxBytes).toString('utf8')
}
