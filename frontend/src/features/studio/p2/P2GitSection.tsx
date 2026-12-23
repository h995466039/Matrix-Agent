import { useState } from 'react'
import type { FormEvent } from 'react'
import { p2Api, t } from './p2Api'
import type {
  GitActionName,
  GitActionResult,
  GitCommit,
  GitCompareResult,
  GitDiffResult,
  GitHistoryResult,
  GitStatusResult,
  P2Locale,
} from './p2Api'
import { ErrorNotice, Field, Hint, Notice, useAction, useNotify } from './p2Shared'
import type { P2SectionProps } from './p2Shared'

/* -------------------------------------------------------------------------- */
/* Git                                                                        */
/* -------------------------------------------------------------------------- */

type GitView =
  | { kind: 'status'; data: GitStatusResult }
  | { kind: 'diff'; data: GitDiffResult }
  | { kind: 'history'; data: GitHistoryResult }
  | { kind: 'compare'; data: GitCompareResult }
  | { kind: 'action'; data: GitActionResult }

const GIT_ACTIONS: Array<{ value: GitActionName; zh: string; en: string }> = [
  { value: 'stage', zh: 'stage · 暂存文件', en: 'stage · stage files' },
  { value: 'unstage', zh: 'unstage · 取消暂存', en: 'unstage · unstage files' },
  { value: 'commit', zh: 'commit · 提交暂存区', en: 'commit · commit staged changes' },
  { value: 'create_branch', zh: 'create_branch · 创建分支', en: 'create_branch · create branch' },
  { value: 'switch_branch', zh: 'switch_branch · 切换分支', en: 'switch_branch · switch branch' },
  { value: 'switch_tree', zh: 'switch_tree · 切换工作树', en: 'switch_tree · switch working tree' },
]

function splitPaths(raw: string): string[] {
  return raw
    .split(/[\n,]+/)
    .map((entry) => entry.trim())
    .filter((entry) => entry.length > 0)
}

function GitFilesTable({
  files,
  locale,
  onPick,
}: {
  files: Array<{ path: string; status: string; additions?: number; deletions?: number; oldPath?: string }>
  locale: P2Locale
  onPick?: (path: string) => void
}) {
  if (files.length === 0) {
    return <Hint>{t(locale, '没有文件变更。', 'No files.')}</Hint>
  }
  return (
    <div className="studio-p2-table-wrap">
      <table className="studio-p2-table">
        <thead>
          <tr>
            <th>{t(locale, '文件', 'File')}</th>
            <th>{t(locale, '状态', 'Status')}</th>
            <th>{t(locale, '增删', '±')}</th>
            {onPick ? <th>{t(locale, '操作', 'Action')}</th> : null}
          </tr>
        </thead>
        <tbody>
          {files.map((file) => (
            <tr key={`${file.oldPath ?? ''}:${file.path}`}>
              <td>
                <code className="studio-p2-code">{file.path}</code>
                {file.oldPath ? <div className="studio-p2-muted">from {file.oldPath}</div> : null}
              </td>
              <td>
                <span className="studio-p2-tag">{file.status}</span>
              </td>
              <td className="studio-p2-muted">
                {file.additions !== undefined || file.deletions !== undefined
                  ? `+${file.additions ?? 0} / -${file.deletions ?? 0}`
                  : '—'}
              </td>
              {onPick ? (
                <td>
                  <button type="button" className="studio-p2-btn" onClick={() => onPick(file.path)}>
                    {t(locale, '填入 paths', 'Use path')}
                  </button>
                </td>
              ) : null}
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  )
}

function GitCommitList({ commits, locale }: { commits: GitCommit[]; locale: P2Locale }) {
  if (commits.length === 0) {
    return <Hint>{t(locale, '没有提交记录。', 'No commits.')}</Hint>
  }
  return (
    <ul className="studio-p2-list">
      {commits.map((commit) => (
        <li key={commit.hash} className="studio-p2-item">
          <div className="studio-p2-item-main">
            <div>
              <code className="studio-p2-code">{commit.hash.slice(0, 10)}</code> <strong>{commit.subject}</strong>
            </div>
            <div className="studio-p2-muted">
              {commit.author} · {commit.time}
            </div>
          </div>
        </li>
      ))}
    </ul>
  )
}

function GitViewPanel({
  view,
  locale,
  onPick,
}: {
  view: GitView
  locale: P2Locale
  onPick: (path: string) => void
}) {
  if (view.kind === 'status') {
    const files = Array.isArray(view.data.files) ? view.data.files : []
    return (
      <div className="studio-p2-stack">
        <div className="studio-p2-muted">
          {view.data.clean
            ? t(locale, '工作树干净。', 'Working tree is clean.')
            : t(locale, `${files.length} 个文件有改动。`, `${files.length} changed file(s).`)}
        </div>
        <GitFilesTable files={files} locale={locale} onPick={onPick} />
      </div>
    )
  }
  if (view.kind === 'diff') {
    const files = Array.isArray(view.data.files) ? view.data.files : []
    return (
      <div className="studio-p2-stack">
        <GitFilesTable files={files} locale={locale} onPick={onPick} />
        <pre className="studio-p2-pre">{view.data.diff || t(locale, '（无差异）', '(no diff)')}</pre>
      </div>
    )
  }
  if (view.kind === 'history') {
    return <GitCommitList commits={Array.isArray(view.data.commits) ? view.data.commits : []} locale={locale} />
  }
  if (view.kind === 'compare') {
    return (
      <div className="studio-p2-stack">
        <div className="studio-p2-muted studio-p2-wrap-text">
          <code className="studio-p2-code">{view.data.baseCommit}</code> →{' '}
          <code className="studio-p2-code">{view.data.headCommit}</code>
        </div>
        <div className="studio-p2-json-label">{t(locale, '提交', 'Commits')}</div>
        <GitCommitList commits={Array.isArray(view.data.commits) ? view.data.commits : []} locale={locale} />
        <div className="studio-p2-json-label">{t(locale, '文件', 'Files')}</div>
        <GitFilesTable files={Array.isArray(view.data.files) ? view.data.files : []} locale={locale} />
      </div>
    )
  }
  const result = view.data
  return (
    <div className="studio-p2-stack">
      <div className="studio-p2-summary">
        {result.summary ?? t(locale, 'Git 动作已完成。', 'Git action completed.')}
      </div>
      <div className="studio-p2-row">
        <span className="studio-p2-tag">{result.branch}</span>
        <code className="studio-p2-code">{result.head || '(no commits)'}</code>
        <span className="studio-p2-muted">indexDigest {result.indexDigest}</span>
      </div>
      {result.commit ? (
        <div className="studio-p2-muted studio-p2-wrap-text">commit {result.commit}</div>
      ) : null}
      {result.createdBranch ? (
        <div className="studio-p2-muted">created branch {result.createdBranch}</div>
      ) : null}
    </div>
  )
}

export function P2GitSection({ locale, conversationId, projectId, onChanged }: P2SectionProps) {
  const notify = useNotify(onChanged)
  const action = useAction(locale)
  const [gitRef, setGitRef] = useState<{ branch: string; head: string; indexDigest: string } | null>(null)
  const [view, setView] = useState<GitView | null>(null)
  const [diffPath, setDiffPath] = useState('')
  const [historyLimit, setHistoryLimit] = useState('20')
  const [gitActionName, setGitActionName] = useState<GitActionName>('stage')
  const [pathsText, setPathsText] = useState('')
  const [branch, setBranch] = useState('')
  const [message, setMessage] = useState('')
  const [compareBase, setCompareBase] = useState('')
  const [compareHead, setCompareHead] = useState('')
  const busy = action.busy !== ''

  const addPath = (filePath: string) => {
    setPathsText((prev) => {
      const list = splitPaths(prev)
      return list.includes(filePath) ? prev : [...list, filePath].join(', ')
    })
  }

  const loadStatus = () => {
    const project = projectId.trim()
    if (!project) {
      action.setError(t(locale, '请先选择项目。', 'Select a project first.'))
      return
    }
    void action.run('status', async () => {
      const data = await p2Api.gitStatus(conversationId, project)
      setGitRef({ branch: data.branch, head: data.head, indexDigest: data.indexDigest })
      setView({ kind: 'status', data })
      return t(locale, `Git 状态：${data.branch} @ ${data.head || '(no commits)'}。`, `Git status: ${data.branch} @ ${data.head || '(no commits)'}.`)
    })
  }

  const loadDiff = () => {
    const project = projectId.trim()
    if (!project) {
      action.setError(t(locale, '请先选择项目。', 'Select a project first.'))
      return
    }
    void action.run('diff', async () => {
      const data = await p2Api.gitDiff(conversationId, project, diffPath.trim() || undefined)
      setGitRef({ branch: data.branch, head: data.head, indexDigest: data.indexDigest })
      setView({ kind: 'diff', data })
      return t(locale, `已加载 Git 补丁（${data.files?.length ?? 0} 个文件）。`, `Git diff loaded (${data.files?.length ?? 0} files).`)
    })
  }

  const loadHistory = () => {
    const project = projectId.trim()
    if (!project) {
      action.setError(t(locale, '请先选择项目。', 'Select a project first.'))
      return
    }
    const limit = Number(historyLimit)
    if (!Number.isInteger(limit) || limit < 1 || limit > 100) {
      action.setError(t(locale, 'history limit 必须是 1–100 的整数。', 'history limit must be an integer between 1 and 100.'))
      return
    }
    void action.run('history', async () => {
      const data = await p2Api.gitHistory(conversationId, project, limit)
      setGitRef({ branch: data.branch, head: data.head, indexDigest: data.indexDigest })
      setView({ kind: 'history', data })
      return t(locale, `已加载 ${data.commits?.length ?? 0} 条提交记录。`, `Loaded ${data.commits?.length ?? 0} commits.`)
    })
  }

  const runCompare = () => {
    const project = projectId.trim()
    if (!project) {
      action.setError(t(locale, '请先选择项目。', 'Select a project first.'))
      return
    }
    const base = compareBase.trim()
    const head = compareHead.trim()
    if (!base || !head) {
      action.setError(t(locale, '比较需要 base 与 head。', 'Compare requires base and head.'))
      return
    }
    void action.run('compare', async () => {
      const data = await p2Api.gitCompare(conversationId, project, base, head)
      setView({ kind: 'compare', data })
      return t(locale, `比较完成：${data.baseCommit?.slice(0, 10)} → ${data.headCommit?.slice(0, 10)}。`, `Compare ready: ${data.baseCommit?.slice(0, 10)} → ${data.headCommit?.slice(0, 10)}.`)
    })
  }

  const submitAction = (event: FormEvent) => {
    event.preventDefault()
    const project = projectId.trim()
    if (!project) {
      action.setError(t(locale, '请先选择项目。', 'Select a project first.'))
      return
    }
    if (!gitRef) {
      action.setError(
        t(
          locale,
          '请先加载 Git Status/Diff/History 获取 expectedHead 与 indexDigest。',
          'Load Git Status/Diff/History first to obtain expectedHead and indexDigest.',
        ),
      )
      return
    }
    if (!gitRef.head) {
      action.setError(
        t(locale, '仓库尚无 HEAD 提交，无法执行 Git 写操作。', 'Repository has no HEAD commit yet; Git writes are unavailable.'),
      )
      return
    }
    const actionName = gitActionName
    const body = {
      scope: { conversationId, projectId: project },
      action: actionName,
      expectedHead: gitRef.head,
      indexDigest: gitRef.indexDigest,
    } as {
      scope: { conversationId: string; projectId: string }
      action: GitActionName
      expectedHead: string
      indexDigest: string
      paths?: string[]
      branch?: string
      message?: string
    }
    if (actionName === 'stage' || actionName === 'unstage') {
      const paths = splitPaths(pathsText)
      if (paths.length === 0) {
        action.setError(t(locale, 'stage/unstage 需要 paths。', 'stage/unstage requires paths.'))
        return
      }
      body.paths = paths
    } else if (actionName === 'commit') {
      const commitMessage = message.trim()
      if (!commitMessage) {
        action.setError(t(locale, 'commit 需要 message。', 'commit requires message.'))
        return
      }
      body.message = commitMessage
    } else if (actionName === 'create_branch' || actionName === 'switch_branch') {
      const nextBranch = branch.trim()
      if (!nextBranch) {
        action.setError(t(locale, '该动作需要 branch。', 'branch is required for this action.'))
        return
      }
      body.branch = nextBranch
    } else if (branch.trim()) {
      body.branch = branch.trim()
    }
    void action.run('git-action', async () => {
      const data = await p2Api.gitAction(conversationId, body)
      setGitRef({ branch: data.branch, head: data.head, indexDigest: data.indexDigest })
      setView({ kind: 'action', data })
      notify()
      return t(locale, `Git 动作完成：${data.summary ?? actionName}。`, `Git action completed: ${data.summary ?? actionName}.`)
    })
  }

  const needsPaths = gitActionName === 'stage' || gitActionName === 'unstage'
  const needsMessage = gitActionName === 'commit'
  const needsBranch =
    gitActionName === 'create_branch' ||
    gitActionName === 'switch_branch' ||
    gitActionName === 'switch_tree'

  return (
    <div className="studio-p2-stack">
      {action.error ? (
        <ErrorNotice message={action.error} />
      ) : action.notice ? (
        <Notice message={action.notice} />
      ) : null}
      {!projectId ? (
        <Hint>{t(locale, 'Git 工具需要项目范围，请先在上方选择或填写项目。', 'Git tools need a project scope; choose or enter one above.')}</Hint>
      ) : null}

      <section className="studio-p2-card">
        <h3>{t(locale, 'Git 读取', 'Git read')}</h3>
        <div className="studio-p2-row studio-p2-row-end">
          <button type="button" className="studio-p2-btn" disabled={busy} onClick={loadStatus}>
            {action.busy === 'status' ? t(locale, '读取中…', 'Loading…') : t(locale, 'Status', 'Status')}
          </button>
          <label className="studio-p2-inline-field">
            <span>diff path</span>
            <input
              type="text"
              value={diffPath}
              placeholder={t(locale, '可选，文件路径', 'optional file path')}
              onChange={(event) => setDiffPath(event.target.value)}
            />
          </label>
          <button type="button" className="studio-p2-btn" disabled={busy} onClick={loadDiff}>
            {action.busy === 'diff' ? t(locale, '读取中…', 'Loading…') : t(locale, 'Diff', 'Diff')}
          </button>
          <label className="studio-p2-inline-field">
            <span>history limit</span>
            <input
              type="text"
              inputMode="numeric"
              className="studio-p2-input-sm"
              value={historyLimit}
              onChange={(event) => setHistoryLimit(event.target.value)}
            />
          </label>
          <button type="button" className="studio-p2-btn" disabled={busy} onClick={loadHistory}>
            {action.busy === 'history' ? t(locale, '读取中…', 'Loading…') : t(locale, 'History', 'History')}
          </button>
        </div>
        <div className="studio-p2-row studio-p2-row-end studio-p2-subsection">
          <label className="studio-p2-inline-field">
            <span>compare base</span>
            <input
              type="text"
              value={compareBase}
              placeholder="main / HEAD~1 / commit"
              onChange={(event) => setCompareBase(event.target.value)}
            />
          </label>
          <label className="studio-p2-inline-field">
            <span>compare head</span>
            <input
              type="text"
              value={compareHead}
              placeholder="feature-branch / HEAD"
              onChange={(event) => setCompareHead(event.target.value)}
            />
          </label>
          <button type="button" className="studio-p2-btn" disabled={busy} onClick={runCompare}>
            {action.busy === 'compare' ? t(locale, '比较中…', 'Comparing…') : t(locale, 'Compare', 'Compare')}
          </button>
        </div>

        {gitRef ? (
          <div className="studio-p2-row studio-p2-subsection">
            <span className="studio-p2-tag">{gitRef.branch}</span>
            <code className="studio-p2-code">{gitRef.head || '(no commits)'}</code>
            <span className="studio-p2-muted studio-p2-wrap-text">indexDigest {gitRef.indexDigest}</span>
          </div>
        ) : null}
        {view ? (
          <div className="studio-p2-subsection">
            <GitViewPanel view={view} locale={locale} onPick={addPath} />
          </div>
        ) : (
          <Hint className="studio-p2-subsection">{t(locale, '点击 Status / Diff / History 读取仓库状态。', 'Click Status / Diff / History to read the repository.')}</Hint>
        )}
      </section>

      <section className="studio-p2-card">
        <h3>{t(locale, 'Git 写操作', 'Git write')}</h3>
        <form className="studio-p2-stack" onSubmit={submitAction}>
          <div className="studio-p2-grid-2">
            <Field label={t(locale, '动作 action', 'Action')}>
              <select
                value={gitActionName}
                onChange={(event) => setGitActionName(event.target.value as GitActionName)}
              >
                {GIT_ACTIONS.map((entry) => (
                  <option key={entry.value} value={entry.value}>
                    {t(locale, entry.zh, entry.en)}
                  </option>
                ))}
              </select>
            </Field>
            <div className="studio-p2-field">
              <span>expectedHead / indexDigest</span>
              <div className="studio-p2-readonly studio-p2-wrap-text">
                {gitRef
                  ? `${gitRef.head || '(no commits)'} · ${gitRef.indexDigest}`
                  : t(locale, '尚未加载 Git 状态', 'Git status not loaded yet')}
              </div>
            </div>
          </div>
          {needsPaths ? (
            <Field label={t(locale, 'paths（逗号或换行分隔）', 'paths (comma or newline separated)')}>
              <input
                type="text"
                value={pathsText}
                placeholder="src/a.ts, src/b.ts"
                onChange={(event) => setPathsText(event.target.value)}
              />
            </Field>
          ) : null}
          {needsMessage ? (
            <Field label={t(locale, '提交说明 message', 'Commit message')}>
              <input
                type="text"
                value={message}
                placeholder={t(locale, '描述本次提交', 'Describe this commit')}
                onChange={(event) => setMessage(event.target.value)}
              />
            </Field>
          ) : null}
          {needsBranch ? (
            <Field
              label={
                gitActionName === 'switch_tree'
                  ? t(locale, 'branch（可选）', 'branch (optional)')
                  : t(locale, 'branch', 'branch')
              }
            >
              <input
                type="text"
                value={branch}
                placeholder="feature/next"
                onChange={(event) => setBranch(event.target.value)}
              />
            </Field>
          ) : null}
          <div className="studio-p2-row">
            <button type="submit" className="studio-p2-btn studio-p2-btn-primary" disabled={busy}>
              {action.busy === 'git-action'
                ? t(locale, '执行中…', 'Running…')
                : t(locale, '执行 Git 动作', 'Run Git action')}
            </button>
            <span className="studio-p2-hint">
              {t(locale, '写前需先加载 Status/Diff/History；冲突 409 后请重读。', 'Load Status/Diff/History first; reload after a 409 conflict.')}
            </span>
          </div>
        </form>
      </section>
    </div>
  )
}
