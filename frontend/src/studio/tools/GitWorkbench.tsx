import { useCallback, useEffect, useMemo, useRef, useState, type FormEvent } from 'react'
import {
  FileCode,
  FileDiff,
  GitBranch,
  GitBranchPlus,
  GitCommitHorizontal,
  History,
  LoaderCircle,
  RefreshCw,
  X,
} from 'lucide-react'
import {
  P2ApiError,
  p2Api,
  type GitActionName,
  type GitActionRequest,
  type GitActionResult,
  type GitDiffResult,
  type GitHistoryResult,
  type GitStatusResult,
} from '../../features/studio/p2/p2Api'
import { formatShortTime } from '../types'
import {
  Loading,
  NoConversation,
  Notice,
  Pill,
  ProjectSelect,
  toolError,
  toolErrorBrief,
  useConversationProjection,
  useFeatureFlag,
  useProjectSelection,
  useToolProjects,
  useToolToast,
  type PillTone,
} from './shared'

const DIFF_LINE_LIMIT = 1200

function fileTone(status: string): PillTone {
  if (status === 'modified') return 'warn'
  if (status === 'added') return 'ok'
  if (status === 'deleted') return 'danger'
  if (status === 'untracked') return 'blue'
  return 'neutral'
}

function fileLabel(status: string): string {
  if (status === 'modified') return '修改'
  if (status === 'added') return '新增'
  if (status === 'deleted') return '删除'
  if (status === 'untracked') return '未跟踪'
  return status || '改动'
}

function diffLineKind(line: string): 'add' | 'del' | 'hunk' | 'meta' | 'ctx' {
  if (
    line.startsWith('+++') ||
    line.startsWith('---') ||
    line.startsWith('diff --git') ||
    line.startsWith('index ')
  ) {
    return 'meta'
  }
  if (line.startsWith('@@')) return 'hunk'
  if (line.startsWith('+')) return 'add'
  if (line.startsWith('-')) return 'del'
  return 'ctx'
}

export default function GitWorkbench({ conversationId }: { conversationId: string | null }) {
  if (!conversationId) {
    return <NoConversation detail="打开一个会话后即可查看与操作项目 Git。" />
  }
  return <GitPanel key={conversationId} conversationId={conversationId} />
}

function GitPanel({ conversationId }: { conversationId: string }) {
  const projection = useConversationProjection(conversationId)
  const projects = useToolProjects(projection)
  const [projectId, selectProject] = useProjectSelection(projects)
  const enabled = useFeatureFlag('git')
  const toast = useToolToast()

  const [status, setStatus] = useState<GitStatusResult | null>(null)
  const [diff, setDiff] = useState<GitDiffResult | null>(null)
  const [diffPath, setDiffPath] = useState('')
  const [diffError, setDiffError] = useState<string | null>(null)
  const [history, setHistory] = useState<GitHistoryResult | null>(null)
  const [historyError, setHistoryError] = useState<string | null>(null)
  const [error, setError] = useState<string | null>(null)
  const [actionError, setActionError] = useState<string | null>(null)
  const [notice, setNotice] = useState<string | null>(null)
  const [selectedPath, setSelectedPath] = useState<string | null>(null)
  const [busy, setBusy] = useState<string | null>(null)
  const [commitMessage, setCommitMessage] = useState('')
  const [branchName, setBranchName] = useState('')
  const requestSeq = useRef(0)

  const refreshAll = useCallback(
    async (silent = false): Promise<void> => {
      if (!projectId || !enabled) {
        setStatus(null)
        setDiff(null)
        setHistory(null)
        return
      }
      const seq = ++requestSeq.current
      setBusy('refresh')
      try {
        const [statusRes, diffRes, historyRes] = await Promise.allSettled([
          p2Api.gitStatus(conversationId, projectId),
          p2Api.gitDiff(conversationId, projectId),
          p2Api.gitHistory(conversationId, projectId),
        ])
        if (seq !== requestSeq.current) return
        if (statusRes.status === 'rejected') {
          setStatus(null)
          setDiff(null)
          setHistory(null)
          setDiffError(null)
          setHistoryError(null)
          setSelectedPath(null)
          setDiffPath('')
          setError(toolError(statusRes.reason))
          if (!silent) toast.error('无法读取 Git 状态', statusRes.reason)
          return
        }
        setError(null)
        setStatus(statusRes.value)
        setSelectedPath(null)
        setDiffPath('')
        if (diffRes.status === 'fulfilled') {
          setDiff(diffRes.value)
          setDiffError(null)
        } else {
          setDiff(null)
          setDiffError(toolError(diffRes.reason))
        }
        if (historyRes.status === 'fulfilled') {
          setHistory(historyRes.value)
          setHistoryError(null)
        } else {
          setHistory(null)
          setHistoryError(toolError(historyRes.reason))
        }
      } catch (err) {
        if (seq !== requestSeq.current) return
        setError(toolError(err))
        if (!silent) toast.error('无法读取 Git 状态', err)
      } finally {
        if (seq === requestSeq.current) setBusy(null)
      }
    },
    [conversationId, projectId, enabled, toast],
  )

  useEffect(() => {
    setStatus(null)
    setDiff(null)
    setDiffPath('')
    setHistory(null)
    setError(null)
    setDiffError(null)
    setHistoryError(null)
    setActionError(null)
    setNotice(null)
    setSelectedPath(null)
    setCommitMessage('')
    setBranchName('')
    if (!enabled) return
    void refreshAll()
    return () => {
      requestSeq.current += 1
    }
  }, [enabled, refreshAll])

  const manualRefresh = () => {
    if (busy) return
    setActionError(null)
    setNotice(null)
    void refreshAll()
  }

  const toggleDiff = async (filePath: string) => {
    if (!projectId || busy) return
    const target = selectedPath === filePath ? '' : filePath
    setSelectedPath(target || null)
    setDiffError(null)
    setBusy('diff')
    const seq = ++requestSeq.current
    try {
      const res = await p2Api.gitDiff(conversationId, projectId, target || undefined)
      if (seq !== requestSeq.current) return
      setDiff(res)
      setDiffPath(target)
    } catch (err) {
      if (seq !== requestSeq.current) return
      setDiffError(toolError(err))
      toast.error('读取 Diff 失败', err)
    } finally {
      if (seq === requestSeq.current) setBusy(null)
    }
  }

  const runGit = async (
    busyKey: string,
    action: GitActionName,
    label: string,
    extra: Pick<GitActionRequest, 'paths' | 'branch' | 'message'>,
    detail?: string,
  ) => {
    if (!projectId || !status || busy) return
    const currentHead = status.head
    const currentDigest = status.indexDigest
    setBusy(busyKey)
    setActionError(null)
    setNotice(null)
    try {
      const body: GitActionRequest = {
        scope: { conversationId, projectId },
        action,
        expectedHead: currentHead,
        indexDigest: currentDigest,
        ...extra,
      }
      const res: GitActionResult = await p2Api.gitAction(conversationId, body)
      setStatus((prev) =>
        prev ? { ...prev, branch: res.branch, head: res.head, indexDigest: res.indexDigest } : prev,
      )
      const summary = res.summary ?? `${label}成功`
      setNotice(res.commit ? `${summary} · ${res.commit.slice(0, 7)}` : summary)
      toast.success(summary, detail)
      if (action === 'commit') setCommitMessage('')
      if (action === 'create_branch') setBranchName('')
      await refreshAll(true)
    } catch (err) {
      setActionError(`${label}失败：${toolError(err)}`)
      if (err instanceof P2ApiError && err.status === 409) {
        toast.warn(
          err.code === 'VERSION_CONFLICT' ? 'Git 状态已变化，已重新读取' : 'Git 操作未执行',
          toolErrorBrief(err),
        )
        await refreshAll(true)
      } else {
        toast.error(`${label}失败`, err)
      }
    } finally {
      setBusy(null)
    }
  }

  const submitCommit = (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault()
    const message = commitMessage.trim()
    if (!message) {
      toast.warn('请填写提交信息', '提交信息不能为空。')
      return
    }
    void runGit('commit', 'commit', '提交', { message }, message)
  }

  const submitBranch = (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault()
    const branch = branchName.trim()
    if (!branch) {
      toast.warn('请填写分支名称', '例如 feature/checkout')
      return
    }
    void runGit('branch', 'create_branch', '创建分支', { branch }, branch)
  }

  const stageFile = (filePath: string) => {
    void runGit(`stage:${filePath}`, 'stage', '暂存', { paths: [filePath] }, filePath)
  }

  const unstageFile = (filePath: string) => {
    void runGit(`unstage:${filePath}`, 'unstage', '取消暂存', { paths: [filePath] }, filePath)
  }

  const diffLines = useMemo(() => {
    const raw = diff?.diff ?? ''
    if (!raw) return []
    const all = raw.replace(/\r\n/g, '\n').split('\n')
    if (all.length > 0 && all[all.length - 1] === '') all.pop()
    return all
  }, [diff])

  if (!enabled) {
    return (
      <div className="mt">
        <div className="mt-empty" role="status">
          <span className="mt-empty__icon">
            <GitBranch size={22} aria-hidden="true" />
          </span>
          <strong>Git 不可用</strong>
          <span>当前服务未启用 Git 能力。</span>
        </div>
      </div>
    )
  }

  const busyNow = busy !== null
  const dirty = status ? status.files.length > 0 || status.dirty === true || status.clean === false : false

  return (
    <div className="mt" aria-label="Git 工作台">
      <div className="mt-bar">
        <ProjectSelect projects={projects} value={projectId} onChange={selectProject} />
        <span className="mt-grow" />
        <button
          type="button"
          className="mt-icon-btn"
          onClick={manualRefresh}
          disabled={busyNow || !projectId}
          aria-label="刷新 Git 状态"
          title="刷新状态、Diff 与历史"
        >
          <RefreshCw size={14} className={busy === 'refresh' ? 'mt-spin' : undefined} aria-hidden="true" />
        </button>
      </div>

      {actionError ? (
        <div className="mt-pad">
          <Notice tone="error">{actionError}</Notice>
        </div>
      ) : null}

      {!status ? (
        <div className="mt-scroll">
          {error ? (
            <Notice
              tone="error"
              action={
                <button type="button" className="mt-btn" onClick={manualRefresh} disabled={busyNow}>
                  重试
                </button>
              }
            >
              {error}
            </Notice>
          ) : busy === 'refresh' ? (
            <Loading label="正在读取 Git 状态…" />
          ) : (
            <div className="mt-empty">
              <span className="mt-empty__icon">
                <GitBranch size={22} aria-hidden="true" />
              </span>
              <strong>还没有 Git 状态</strong>
              <span>
                {projects.length === 0
                  ? '当前会话没有关联项目。请先在会话中添加项目。'
                  : '选择项目后会自动读取分支、工作树与提交历史。'}
              </span>
            </div>
          )}
        </div>
      ) : (
        <div className="mt-scroll">
          {error ? <Notice tone="error">{error}</Notice> : null}
          {notice ? <Notice tone="ok">{notice}</Notice> : null}

          <section className="mt-card" aria-label="工作树状态">
            <div className="mt-card__head">
              <h4 className="mt-title">
                <GitBranch size={14} aria-hidden="true" /> 工作树
              </h4>
              <Pill tone="blue">{status.branch || 'HEAD'}</Pill>
              <Pill tone={dirty ? 'warn' : 'ok'}>{dirty ? '有改动' : '干净'}</Pill>
              <span className="mt-grow" />
              <span className="mt-meta-text">
                HEAD{' '}
                <code className="mt-code" title={status.head}>
                  {status.head ? status.head.slice(0, 7) : '（无提交）'}
                </code>
              </span>
              <span className="mt-meta-text">
                索引{' '}
                <code className="mt-code" title={status.indexDigest}>
                  {status.indexDigest.slice(0, 8)}
                </code>
              </span>
            </div>
            {status.files.length === 0 ? (
              <p className="mt-muted mt-small">工作树干净，没有未提交的改动。</p>
            ) : (
              <ul className="mt-files">
                {status.files.map((file) => (
                  <li
                    key={file.path}
                    className="mt-file"
                    data-selected={selectedPath === file.path ? 'true' : undefined}
                  >
                    <button
                      type="button"
                      className="mt-file__main"
                      onClick={() => void toggleDiff(file.path)}
                      aria-pressed={selectedPath === file.path}
                      title={`查看 ${file.path} 的 Diff`}
                      disabled={busyNow}
                    >
                      <FileCode size={13} aria-hidden="true" />
                      <span className="mt-file__path">{file.path}</span>
                      <Pill tone={fileTone(file.status)}>{fileLabel(file.status)}</Pill>
                      {file.additions !== undefined || file.deletions !== undefined ? (
                        <span className="mt-file__stat">
                          {file.additions !== undefined ? <span className="mt-add">+{file.additions}</span> : null}
                          {file.deletions !== undefined ? <span className="mt-del">-{file.deletions}</span> : null}
                        </span>
                      ) : null}
                    </button>
                    <button
                      type="button"
                      className="mt-mini"
                      onClick={() => stageFile(file.path)}
                      disabled={busyNow}
                      title={`暂存 ${file.path}`}
                    >
                      {busy === `stage:${file.path}` ? (
                        <LoaderCircle size={11} className="mt-spin" aria-hidden="true" />
                      ) : null}
                      暂存
                    </button>
                    <button
                      type="button"
                      className="mt-mini"
                      onClick={() => unstageFile(file.path)}
                      disabled={busyNow}
                      title={`取消暂存 ${file.path}`}
                    >
                      {busy === `unstage:${file.path}` ? (
                        <LoaderCircle size={11} className="mt-spin" aria-hidden="true" />
                      ) : null}
                      取消暂存
                    </button>
                  </li>
                ))}
              </ul>
            )}
          </section>

          <section className="mt-card" aria-label="Diff">
            <div className="mt-card__head">
              <h4 className="mt-title">
                <FileDiff size={14} aria-hidden="true" /> Diff
              </h4>
              <Pill tone="neutral">{diffPath || '全部改动'}</Pill>
              {diffPath ? (
                <button
                  type="button"
                  className="mt-icon-btn"
                  onClick={() => void toggleDiff(diffPath)}
                  disabled={busyNow}
                  aria-label="查看全部 Diff"
                  title="查看全部 Diff"
                >
                  <X size={14} aria-hidden="true" />
                </button>
              ) : null}
              <span className="mt-grow" />
              {busy === 'diff' ? <LoaderCircle size={14} className="mt-spin" aria-hidden="true" /> : null}
            </div>
            {diffError ? <Notice tone="error">{diffError}</Notice> : null}
            {diffLines.length > 0 ? (
              <>
                <div className="mt-diff" role="region" aria-label="Git 补丁内容" tabIndex={0}>
                  {diffLines.slice(0, DIFF_LINE_LIMIT).map((line, index) => (
                    <span key={index} className="mt-diff__line" data-kind={diffLineKind(line)}>
                      {line.length > 0 ? line : '\u00a0'}
                    </span>
                  ))}
                </div>
                {diffLines.length > DIFF_LINE_LIMIT ? (
                  <small className="mt-muted">
                    Diff 较长，仅显示前 {DIFF_LINE_LIMIT} 行（共 {diffLines.length} 行）。
                  </small>
                ) : null}
              </>
            ) : (
              <p className="mt-muted mt-small">
                {diffError ? 'Diff 读取失败。' : '没有可显示的 Diff（工作树可能干净，或该路径没有改动）。'}
              </p>
            )}
          </section>

          <section className="mt-card" aria-label="提交与分支">
            <div className="mt-card__head">
              <h4 className="mt-title">
                <GitCommitHorizontal size={14} aria-hidden="true" /> 提交与分支
              </h4>
            </div>
            <form className="mt-inline-form" onSubmit={submitCommit}>
              <input
                className="mt-input"
                value={commitMessage}
                onChange={(event) => setCommitMessage(event.target.value)}
                placeholder="提交信息（仅提交已暂存内容）"
                aria-label="提交信息"
                maxLength={4000}
                disabled={busyNow}
                autoComplete="off"
              />
              <button
                type="submit"
                className="mt-btn mt-primary"
                disabled={busyNow || commitMessage.trim().length === 0}
              >
                {busy === 'commit' ? (
                  <LoaderCircle size={14} className="mt-spin" aria-hidden="true" />
                ) : (
                  <GitCommitHorizontal size={14} aria-hidden="true" />
                )}
                提交
              </button>
            </form>
            <small className="mt-muted">
              提交将包含暂存区内的全部改动；未暂存的文件不会进入本次提交。
            </small>
            <form className="mt-inline-form" onSubmit={submitBranch}>
              <input
                className="mt-input"
                value={branchName}
                onChange={(event) => setBranchName(event.target.value)}
                placeholder="新分支名称，例如 feature/checkout"
                aria-label="新分支名称"
                maxLength={120}
                disabled={busyNow}
                autoComplete="off"
                spellCheck={false}
              />
              <button
                type="submit"
                className="mt-btn"
                disabled={busyNow || branchName.trim().length === 0}
              >
                {busy === 'branch' ? (
                  <LoaderCircle size={14} className="mt-spin" aria-hidden="true" />
                ) : (
                  <GitBranchPlus size={14} aria-hidden="true" />
                )}
                创建分支
              </button>
            </form>
          </section>

          <section className="mt-card" aria-label="提交历史">
            <div className="mt-card__head">
              <h4 className="mt-title">
                <History size={14} aria-hidden="true" /> 历史
                <Pill tone="neutral">{history?.commits.length ?? 0}</Pill>
              </h4>
              {history ? <span className="mt-meta-text">@{history.branch || status.branch}</span> : null}
            </div>
            {historyError ? <Notice tone="error">{historyError}</Notice> : null}
            {history && history.commits.length > 0 ? (
              <ul className="mt-commits">
                {history.commits.map((commit) => (
                  <li key={commit.hash} className="mt-commit">
                    <code className="mt-commit__hash" title={commit.hash}>
                      {commit.hash.slice(0, 7)}
                    </code>
                    <div className="mt-commit__body">
                      <span className="mt-commit__subject">{commit.subject || '（无提交信息）'}</span>
                      <small className="mt-muted">
                        {commit.author || '未知作者'}
                        {commit.time ? ` · ${formatShortTime(commit.time)}` : ''}
                      </small>
                    </div>
                  </li>
                ))}
              </ul>
            ) : !historyError ? (
              <p className="mt-muted mt-small">{history ? '暂无提交记录。' : '正在读取提交历史…'}</p>
            ) : null}
          </section>
        </div>
      )}
    </div>
  )
}
