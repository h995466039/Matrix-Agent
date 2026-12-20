import fs from 'node:fs'
import path from 'node:path'
import { z } from 'zod'
import type { RelayDatabase } from '../db.js'
import type { RuntimeEnvironment } from '../env.js'
import { runCommandCapture } from '../process.js'
import { nowIso, parseJson, sha256 } from '../util.js'

const runnerResultSchema = z.object({
  revision: z.string(),
  checks: z
    .array(
      z.object({
        name: z.string().trim().min(1).max(150),
        passed: z.boolean(),
        detail: z.string().max(500).optional(),
      }),
    )
    .min(1)
    .max(100),
})

export interface JointRunnerResolution {
  configured: boolean
  valid: boolean
  runner?: string
  digest: string | null
  reason?: string
}

export function resolveJointRunner(env: Pick<RuntimeEnvironment, 'integrationRunner'>): JointRunnerResolution {
  const configured = !!env.integrationRunner
  if (!configured) return { configured: false, valid: false, digest: null, reason: 'unconfigured' }
  const file = env.integrationRunner!
  if (!path.isAbsolute(file) || !/\.[cm]?js$/i.test(file)) {
    return { configured: true, valid: false, digest: null, reason: 'invalid_runner' }
  }
  try {
    if (!fs.lstatSync(file).isFile()) {
      return { configured: true, valid: false, digest: null, reason: 'invalid_runner' }
    }
    const runner = fs.realpathSync.native(file)
    return { configured: true, valid: true, runner, digest: sha256(fs.readFileSync(runner)) }
  } catch {
    return { configured: true, valid: false, digest: null, reason: 'invalid_runner' }
  }
}

export interface JointSnapshotProject {
  code: string
  runId: string
  attemptId: string
  commit: string
}

export interface JointSnapshotOutcome {
  state: 'passed' | 'failed'
  summary: string
  checks: Array<{ name: string; passed: boolean; detail?: string }>
  failureProjects: string[]
  runnerDigest: string
  manifestDigest: string
  resultDigest: string
  startedAt: string
  finishedAt: string
}

export function jointManifestDigest(input: {
  revision: string
  missionId: string
  projects: JointSnapshotProject[]
}): string {
  return sha256(
    JSON.stringify({
      revision: input.revision,
      missionId: input.missionId,
      projects: input.projects.map((project) => ({
        code: project.code,
        runId: project.runId,
        attemptId: project.attemptId,
        commit: project.commit,
      })),
    }),
  )
}

function failureProjectsFor(
  checks: Array<{ name: string; passed: boolean; detail?: string }>,
  projects: JointSnapshotProject[],
): string[] {
  const failed = checks.filter((check) => !check.passed)
  if (!failed.length) return []
  const owners = new Set<string>()
  for (const check of failed) {
    const haystack = `${check.name} ${check.detail ?? ''}`.toUpperCase()
    const matched = projects.filter((project) =>
      new RegExp(`(^|[^A-Z0-9_-])${project.code.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}([^A-Z0-9_-]|$)`).test(
        haystack,
      ),
    )
    if (matched.length) {
      for (const project of matched) owners.add(project.code)
    } else {
      for (const project of projects) owners.add(project.code)
    }
  }
  return [...owners].sort()
}

export async function runJointSnapshot(input: {
  db: RelayDatabase
  env: RuntimeEnvironment
  missionId: string
  revision: string
  projects: JointSnapshotProject[]
  runner?: JointRunnerResolution
  onSpawn?: (pid: number) => void
}): Promise<JointSnapshotOutcome> {
  const startedAt = nowIso()
  const runner = input.runner ?? resolveJointRunner(input.env)
  const runnerDigest = runner.digest ?? ''
  const manifestDigest = jointManifestDigest({
    revision: input.revision,
    missionId: input.missionId,
    projects: input.projects,
  })
  const finish = (
    state: 'passed' | 'failed',
    summary: string,
    checks: Array<{ name: string; passed: boolean; detail?: string }> = [],
  ): JointSnapshotOutcome => {
    const finishedAt = nowIso()
    const failureProjects = failureProjectsFor(checks, input.projects)
    const resultDigest = sha256(
      JSON.stringify({
        revision: input.revision,
        projects: input.projects,
        runnerDigest,
        manifestDigest,
        state,
        summary,
        checks,
        failureProjects,
      }),
    )
    return {
      state,
      summary,
      checks,
      failureProjects,
      runnerDigest,
      manifestDigest,
      resultDigest,
      startedAt,
      finishedAt,
    }
  }
  if (!runner.valid || !runner.runner || !runner.digest) {
    return finish(
      'failed',
      runner.reason === 'unconfigured' ? '尚未配置联调程序。' : '联调程序配置无效。',
    )
  }
  if (!input.projects.length) return finish('failed', '没有可联调的项目提交。')
  for (const project of input.projects) {
    if (!/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/i.test(project.commit)) {
      return finish('failed', `项目 ${project.code} 缺少有效提交，不能联调。`)
    }
  }

  let scratch = ''
  try {
    fs.mkdirSync(input.env.tempDir, { recursive: true })
    const root = fs.realpathSync.native(input.env.tempDir)
    scratch = fs.mkdtempSync(path.join(root, 'joint-'))
    const safeEnv = Object.fromEntries(
      Object.entries(process.env).filter(([key]) =>
        /^(PATH|PATHEXT|SystemRoot|SystemDrive|WINDIR|ComSpec|LANG|LC_ALL)$/i.test(key),
      ),
    )
    const isolated = {
      ...safeEnv,
      HOME: scratch,
      USERPROFILE: scratch,
      TMPDIR: scratch,
      TMP: scratch,
      TEMP: scratch,
      GIT_CONFIG_NOSYSTEM: '1',
      GIT_TERMINAL_PROMPT: '0',
      GIT_CEILING_DIRECTORIES: root,
    }
    const projects: Array<JointSnapshotProject & { directory: string }> = []
    for (const [index, project] of input.projects.entries()) {
      const source = input.db
        .prepare('SELECT path FROM projects WHERE code = ?')
        .get(project.code) as { path: string } | undefined
      if (!source || !path.isAbsolute(source.path)) return finish('failed', '缺少可访问的仓库路径。')
      const cwd = path.join(scratch, `repo-${index}`)
      fs.mkdirSync(cwd)
      for (const args of [
        ['init', '-q'],
        [
          '-c',
          'protocol.allow=never',
          '-c',
          'protocol.file.allow=always',
          'fetch',
          '--no-tags',
          '--no-recurse-submodules',
          '--depth=1',
          '--',
          source.path,
          project.commit,
        ],
        ['checkout', '--quiet', '--detach', project.commit],
      ]) {
        const result = await runCommandCapture('git', args, {
          env: isolated,
          cwd,
          timeoutMs: 30000,
          maxOutputBytes: 4096,
        })
        if (result.exitCode !== 0 || result.timedOut) return finish('failed', '未能准备联调所需的版本快照。')
      }
      projects.push({ ...project, directory: cwd })
    }
    const manifest = path.join(scratch, 'manifest.json')
    fs.writeFileSync(
      manifest,
      JSON.stringify({ revision: input.revision, missionId: input.missionId, projects }),
      { flag: 'wx', mode: 0o600 },
    )
    if (sha256(fs.readFileSync(runner.runner)) !== runner.digest) {
      return finish('failed', '联调程序已更改，请重启服务后重新验证。')
    }
    const result = await runCommandCapture(process.execPath, [runner.runner, manifest], {
      cwd: scratch,
      env: isolated,
      timeoutMs: 120000,
      maxOutputBytes: 128 * 1024,
      ...(input.onSpawn ? { onSpawn: input.onSpawn } : {}),
    })
    if (result.timedOut) return finish('failed', '联调超过 120 秒。')
    const data = runnerResultSchema.safeParse(parseJson<unknown>(result.stdout, null))
    if (!data.success || data.data.revision !== input.revision || result.truncated) {
      return finish('failed', '联调没有返回有效的本轮检查结果。')
    }
    const checks = data.data.checks
    const failed = checks.filter((check) => !check.passed).length
    if (result.exitCode === 0 && !failed) {
      return finish('passed', `${checks.length} 项联合检查通过。`, checks)
    }
    return finish(
      'failed',
      failed ? `${failed} 项联合检查失败。` : '联调程序异常退出。',
      checks,
    )
  } catch {
    return finish('failed', '联调执行失败，未返回可验证的检查结果。')
  } finally {
    try {
      if (
        scratch &&
        path.dirname(scratch) === fs.realpathSync.native(input.env.tempDir) &&
        /^joint-[A-Za-z0-9]{6}$/.test(path.basename(scratch)) &&
        fs.existsSync(scratch) &&
        fs.realpathSync.native(scratch) === scratch
      ) {
        fs.rmSync(scratch, { recursive: true, force: true, maxRetries: 4 })
      }
    } catch {
      // Snapshot cleanup is best effort and never masks the persisted outcome.
    }
  }
}
