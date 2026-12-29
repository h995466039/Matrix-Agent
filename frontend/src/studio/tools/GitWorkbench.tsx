import { useCallback, useEffect, useMemo, useRef, useState, type FormEvent } from 'react'
import {
  Copy,
  ExternalLink,
  FileCode,
  FileDiff,
  FolderGit2,
  GitBranch,
  GitBranchPlus,
  GitCommitHorizontal,
  GitCompare,
  GitPullRequest,
  History,
  LoaderCircle,
  Minus,
  Plus,
  RefreshCw,
  Terminal,
  Trash2,
  X,
} from 'lucide-react'
import {
  P2ApiError,
  p2Api,
  type GitActionName,
  type GitActionRequest,
  type GitActionResult,
  type GitCompareResult,
  type GitDiffResult,
  type GitHistoryResult,
  type GitRemoteResult,
  type GitStatusResult,
} from '../../features/studio/p2/p2Api'
import { copyText } from '../../desktop'
import { useStudioActions } from '../store'
import {
  handoffRemoteProviderLabel,
  resolveGitRemoteContext,
} from '../views/handoffModel'
import { formatShortTime } from '../types'
import {
  createProjectWorktree,
  deleteProjectWorktree,
  listProjectWorktrees,
  requestOpenTerminalForWorktree,
  type StudioWorktreeItem,
} from './gitWorktreesApi'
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

interface BranchSwitchConfirmation {
  branch: string
  fromBranch: string
  fromHead: string
  indexDigest: string
}

interface ActionErrorNotice {
  message: string
  suggestion?: string
  diagnostic?: string
}

/** Friendly 409 presentation; raw protocol details stay in the folded diagnostic. */
function gitConflictNotice(error: P2ApiError, label: string): ActionErrorNotice {
  const diagnostic = toolError(error)
  switch (error.code) {
    case 'VERSION_CONFLICT':
      return {
        message: `${label}失败：Git 状态在操作前已发生变化，本次操作未执行。`,
        suggestion: '已重新读取最新分支、HEAD 与索引状态；请核对工作区与暂存区后重新操作。',
        diagnostic,
      }
    case 'WRITER_LOCK_CONFLICT':
      return {
        message: `${label}失败：该项目正被其他会话写入锁定，本次操作未执行。`,
        suggestion: '请等待其他会话完成或释放写锁，刷新状态后再重试。',
        diagnostic,
      }
    case 'RESOURCE_IN_USE':
      return {
        message: `${label}失败：目标分支已存在，本次创建操作未执行。`,
        suggestion: '请更换分支名称，或刷新分支列表后重试。',
        diagnostic,
      }
    case 'ACTION_NOT_READY':
      return {
        message: `${label}失败：${
          /[\u3400-\u9fff]/.test(error.message)
            ? error.message
            : '当前暂存区不满足操作条件。'
        }`,
        suggestion: '请先暂存要提交的文件，或刷新状态确认暂存区后再试。',
        diagnostic,
      }
    case 'INVALID_STATE_TRANSITION':
      return {
        message: `${label}失败：当前工作树状态不允许该操作。`,
        suggestion: '请先提交、暂存或清理未提交改动，刷新状态后再试。',
        diagnostic,
      }
    default:
      return {
        message: `${label}失败：Git 状态发生冲突，本次操作未执行。`,
        suggestion: '请核对刷新后的分支、工作树和暂存区状态后重试。',
        diagnostic,
      }
  }
}

interface GitCompareView {
  base: string
  head: string
  data: GitCompareResult
}

function isDirtyStatus(status: GitStatusResult): boolean {
  return status.files.length > 0 || status.dirty === true || status.clean === false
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
  const actions = useStudioActions()

  const [status, setStatus] = useState<GitStatusResult | null>(null)
  const [diff, setDiff] = useState<GitDiffResult | null>(null)
  const [diffPath, setDiffPath] = useState('')
  const [diffError, setDiffError] = useState<string | null>(null)
  const [history, setHistory] = useState<GitHistoryResult | null>(null)
  const [historyError, setHistoryError] = useState<string | null>(null)
  const [remote, setRemote] = useState<GitRemoteResult | null>(null)
  const [remoteError, setRemoteError] = useState<string | null>(null)
  const [error, setError] = useState<string | null>(null)
  const [actionError, setActionError] = useState<ActionErrorNotice | null>(null)
  const [notice, setNotice] = useState<string | null>(null)
  const [selectedPath, setSelectedPath] = useState<string | null>(null)
  const [busy, setBusy] = useState<string | null>(null)
  const [commitMessage, setCommitMessage] = useState('')
  const [branchName, setBranchName] = useState('')
  const [switchBranchName, setSwitchBranchName] = useState('')
  const [switchConfirm, setSwitchConfirm] = useState<BranchSwitchConfirmation | null>(null)
  const [compareBase, setCompareBase] = useState('')
  const [compareHead, setCompareHead] = useState('')
  const [compareView, setCompareView] = useState<GitCompareView | null>(null)
  const [compareError, setCompareError] = useState<string | null>(null)
  const [worktrees, setWorktrees] = useState<StudioWorktreeItem[]>([])
  const [worktreesError, setWorktreesError] = useState<string | null>(null)
  const [worktreesRoot, setWorktreesRoot] = useState('')
  const [wtBranch, setWtBranch] = useState('')
  const [wtBase, setWtBase] = useState('')
  const [wtName, setWtName] = useState('')
  const [wtDelete, setWtDelete] = useState<{ item: StudioWorktreeItem; force: boolean } | null>(
    null,
  )
  const requestSeq = useRef(0)

  const refreshAll = useCallback(
    async (silent = false): Promise<void> => {
      if (!projectId || !enabled) {
        setStatus(null)
        setDiff(null)
        setHistory(null)
        setRemote(null)
        setRemoteError(null)
        setWorktrees([])
        setWorktreesError(null)
        setWorktreesRoot('')
        return
      }
      const seq = ++requestSeq.current
      setBusy('refresh')
      try {
        const [statusRes, diffRes, historyRes, remoteRes, worktreesRes] =
          await Promise.allSettled([
            p2Api.gitStatus(conversationId, projectId),
            p2Api.gitDiff(conversationId, projectId),
            p2Api.gitHistory(conversationId, projectId),
            p2Api.gitRemote(conversationId, projectId),
            listProjectWorktrees(projectId, conversationId),
          ])
        if (seq !== requestSeq.current) return
        if (worktreesRes.status === 'fulfilled') {
          setWorktrees(worktreesRes.value.items)
          setWorktreesRoot(worktreesRes.value.worktreeRoot)
          setWorktreesError(null)
        } else {
          setWorktrees([])
          setWorktreesRoot('')
          setWorktreesError(toolError(worktreesRes.reason))
        }
        if (statusRes.status === 'rejected') {
          setStatus(null)
          setDiff(null)
          setHistory(null)
          setRemote(null)
          setDiffError(null)
          setHistoryError(null)
          setRemoteError(null)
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
        if (remoteRes.status === 'fulfilled') {
          setRemote(remoteRes.value)
          setRemoteError(null)
        } else {
          setRemote(null)
          setRemoteError(toolError(remoteRes.reason))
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
    setRemote(null)
    setRemoteError(null)
    setActionError(null)
    setNotice(null)
    setSelectedPath(null)
    setCommitMessage('')
    setBranchName('')
    setSwitchBranchName('')
    setSwitchConfirm(null)
    setCompareBase('')
    setCompareHead('')
    setCompareView(null)
    setCompareError(null)
    setWorktrees([])
    setWorktreesError(null)
    setWorktreesRoot('')
    setWtBranch('')
    setWtBase('')
    setWtName('')
    setWtDelete(null)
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
    setCompareError(null)
    setSwitchConfirm(null)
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
    setSwitchConfirm(null)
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
      const conflict = err instanceof P2ApiError && err.status === 409
      const actionNotice = conflict
        ? gitConflictNotice(err, label)
        : { message: `${label}失败：${toolError(err)}` }
      setActionError(actionNotice)
      if (conflict) {
        toast.warn(
          err.code === 'VERSION_CONFLICT' ? 'Git 状态已变化，已重新读取' : 'Git 操作未执行',
          actionNotice.suggestion ?? toolErrorBrief(err),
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

  const submitSwitchRequest = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault()
    if (!projectId || !status || busy) return
    const target = switchBranchName.trim()
    if (!target) {
      toast.warn('请填写目标分支名称', '例如 feature/checkout')
      return
    }
    if (!status.head) {
      toast.warn('无法切换分支', '项目还没有提交（缺少 HEAD）。')
      return
    }
    if (isDirtyStatus(status)) {
      setSwitchConfirm(null)
      toast.warn('工作区有未提交改动，禁止切换分支', '请先提交、暂存或清理改动；不会覆盖脏工作区。')
      return
    }
    if (target === status.branch) {
      setSwitchConfirm(null)
      toast.warn('已经位于目标分支', target)
      return
    }

    setBusy('switch-check')
    setActionError(null)
    setNotice(null)
    try {
      // Re-read before asking for confirmation so a dirty/moved tree never reaches checkout.
      const fresh = await p2Api.gitStatus(conversationId, projectId)
      if (isDirtyStatus(fresh)) {
        setSwitchConfirm(null)
        toast.warn('工作区有未提交改动，禁止切换分支', '请先提交、暂存或清理改动；不会覆盖脏工作区。')
        await refreshAll(true)
        return
      }
      if (!fresh.head) {
        setSwitchConfirm(null)
        toast.warn('无法切换分支', '项目还没有提交（缺少 HEAD）。')
        await refreshAll(true)
        return
      }
      if (fresh.head !== status.head || fresh.indexDigest !== status.indexDigest) {
        setSwitchConfirm(null)
        toast.warn('Git 状态已变化，请确认后重试', '已重新读取最新状态。')
        await refreshAll(true)
        return
      }
      if (target === fresh.branch) {
        setSwitchConfirm(null)
        toast.warn('已经位于目标分支', target)
        return
      }
      setSwitchConfirm({
        branch: target,
        fromBranch: fresh.branch,
        fromHead: fresh.head,
        indexDigest: fresh.indexDigest,
      })
    } catch (err) {
      setSwitchConfirm(null)
      setActionError({ message: `读取 Git 状态失败：${toolError(err)}` })
      toast.error('无法确认切换分支条件', err)
    } finally {
      setBusy(null)
    }
  }

  const confirmBranchSwitch = async () => {
    if (!projectId || !switchConfirm || busy) return
    const target = switchConfirm.branch
    setBusy('switch')
    setActionError(null)
    setNotice(null)
    try {
      // Guard again at confirmation time: external edits must cancel, never be overwritten.
      const fresh = await p2Api.gitStatus(conversationId, projectId)
      if (isDirtyStatus(fresh)) {
        setSwitchConfirm(null)
        toast.warn('工作区有未提交改动，已取消切换', '请先提交、暂存或清理改动；不会覆盖脏工作区。')
        await refreshAll(true)
        return
      }
      if (
        !fresh.head ||
        fresh.head !== switchConfirm.fromHead ||
        fresh.indexDigest !== switchConfirm.indexDigest
      ) {
        setSwitchConfirm(null)
        toast.warn('Git 状态已变化，已重新读取', '请确认最新分支和工作树状态后再切换。')
        await refreshAll(true)
        return
      }
      const res: GitActionResult = await p2Api.gitAction(conversationId, {
        scope: { conversationId, projectId },
        action: 'switch_branch',
        expectedHead: fresh.head,
        indexDigest: fresh.indexDigest,
        branch: target,
      })
      setStatus((prev) =>
        prev ? { ...prev, branch: res.branch, head: res.head, indexDigest: res.indexDigest } : prev,
      )
      const summary = res.summary ?? `切换到分支 ${target}`
      setNotice(summary)
      setSwitchConfirm(null)
      setSwitchBranchName('')
      toast.success(summary, target)
      await refreshAll(true)
    } catch (err) {
      setSwitchConfirm(null)
      const conflict = err instanceof P2ApiError && err.status === 409
      const actionNotice = conflict
        ? gitConflictNotice(err, '切换分支')
        : { message: `切换分支失败：${toolError(err)}` }
      setActionError(actionNotice)
      if (conflict) {
        toast.warn(
          err.code === 'VERSION_CONFLICT' ? 'Git 状态已变化，已重新读取' : 'Git 操作未执行',
          actionNotice.suggestion ?? toolErrorBrief(err),
        )
        await refreshAll(true)
      } else {
        toast.error('切换分支失败', err)
      }
    } finally {
      setBusy(null)
    }
  }

  const submitWorktree = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault()
    if (!projectId || busy) return
    const branch = wtBranch.trim()
    const name = wtName.trim()
    const base = wtBase.trim()
    if (!branch) {
      toast.warn('请填写分支名称', '例如 feature/checkout；本地工作树会在新分支上创建。')
      return
    }
    if (name && !/^[A-Za-z0-9][A-Za-z0-9._-]*$/.test(name)) {
      toast.warn('工作树名称无效', '名称只能包含字母、数字、点、下划线或连字符，且不能以符号开头。')
      return
    }
    setBusy('worktree-create')
    setActionError(null)
    setNotice(null)
    setWtDelete(null)
    try {
      const res = await createProjectWorktree(projectId, {
        branch,
        ...(name ? { name } : {}),
        ...(base ? { base } : {}),
        conversationId,
      })
      const summary = `已创建本地工作树 ${res.worktree.branch ?? res.worktree.id}`
      setNotice(summary)
      toast.success(summary, res.worktree.path)
      setWtBranch('')
      setWtBase('')
      setWtName('')
      await refreshAll(true)
    } catch (err) {
      setActionError({ message: `创建本地工作树失败：${toolError(err)}` })
      toast.error('创建本地工作树失败', err)
    } finally {
      setBusy(null)
    }
  }

  const confirmDeleteWorktree = async () => {
    if (!projectId || !wtDelete || busy) return
    const item = wtDelete.item
    if (!item.head) {
      setWtDelete(null)
      toast.warn('无法删除本地工作树', '工作树缺少 HEAD，无法校验 expectedHead。')
      return
    }
    setBusy(`worktree-delete:${item.id}`)
    setActionError(null)
    setNotice(null)
    try {
      const res = await deleteProjectWorktree(projectId, item.id, {
        expectedHead: item.head,
        confirm: true,
        ...(wtDelete.force ? { force: true } : {}),
      })
      const summary = `已删除本地工作树 ${item.branch ?? res.path}（分支保留）`
      setNotice(summary)
      toast.success('已删除本地工作树', item.branch ?? res.path)
      setWtDelete(null)
      await refreshAll(true)
    } catch (err) {
      setWtDelete(null)
      setActionError({ message: `删除本地工作树失败：${toolError(err)}` })
      toast.error('删除本地工作树失败', err)
      await refreshAll(true)
    } finally {
      setBusy(null)
    }
  }

  const copyWorktreePath = async (item: StudioWorktreeItem) => {
    try {
      await copyText(item.path)
      toast.success('已复制工作树路径', item.path)
    } catch {
      toast.error('复制路径失败', '当前环境无法写入剪贴板，请手动选择路径复制。')
    }
  }

  const openTerminalForWorktree = (item: StudioWorktreeItem) => {
    requestOpenTerminalForWorktree({
      conversationId,
      projectId,
      worktreeId: item.isMain ? '' : item.id,
    })
    actions.setBenchTab('terminal')
  }

  const submitCompare = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault()
    if (!projectId || busy) return
    const base = compareBase.trim()
    const head = compareHead.trim()
    if (!base || !head) {
      toast.warn('请填写比较基准与目标引用', '例如基准 main、目标 feature/checkout。')
      return
    }
    setBusy('compare')
    setCompareError(null)
    setActionError(null)
    setNotice(null)
    try {
      const data = await p2Api.gitCompare(conversationId, projectId, base, head)
      setCompareView({ base, head, data })
      setCompareError(null)
      toast.success('比较完成', `${base}...${head} · ${data.commits.length} 个提交 · ${data.files.length} 个文件`)
    } catch (err) {
      setCompareView(null)
      setCompareError(toolError(err))
      toast.error('比较失败', err)
    } finally {
      setBusy(null)
    }
  }

  const diffLines = useMemo(() => {
    const raw = diff?.diff ?? ''
    if (!raw) return []
    const all = raw.replace(/\r\n/g, '\n').split('\n')
    if (all.length > 0 && all[all.length - 1] === '') all.pop()
    return all
  }, [diff])

  const remoteView = useMemo(() => {
    if (!remote || !remote.remote) return null
    const resolved = resolveGitRemoteContext(remote.remote, {
      branch: remote.localBranch ?? remote.branch,
      upstream: remote.upstream,
    })
    if (!resolved) return null
    return {
      ...resolved,
      branch: remote.localBranch ?? remote.branch,
      head: remote.head,
      upstream: remote.upstream,
      ahead: remote.ahead,
      behind: remote.behind,
    }
  }, [remote])

  const copyRemoteLink = async (url: string, label: string) => {
    try {
      await copyText(url)
      toast.success(`${label}已复制`, url)
    } catch {
      toast.error('复制链接失败', '当前环境无法写入剪贴板，请手动选择链接复制。')
    }
  }

  const openRemoteLink = (url: string) => {
    // Only invoked by an explicit click; never prefetches or contacts the network otherwise.
    const opened = window.open(url, '_blank', 'noopener,noreferrer')
    if (!opened) {
      toast.warn('浏览器拦截了新窗口', '请允许弹出窗口，或复制链接后手动打开。')
    }
  }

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
  const dirty = status ? isDirtyStatus(status) : false
  const switchBlockedReason = !status
    ? '尚未读取 Git 状态。'
    : !status.head
      ? '项目还没有提交（缺少 HEAD），无法切换分支。'
      : dirty
        ? '工作区有未提交改动；为防止覆盖，切换分支已禁用。请先提交、暂存或清理改动。'
        : null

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
          <Notice tone="error">
            <div className="mt-action-error">
              <span className="mt-action-error__summary">{actionError.message}</span>
              {actionError.suggestion ? (
                <span className="mt-action-error__hint">处理建议：{actionError.suggestion}</span>
              ) : null}
              {actionError.diagnostic ? (
                <details className="mt-action-error__raw">
                  <summary>查看诊断信息</summary>
                  <pre>{actionError.diagnostic}</pre>
                </details>
              ) : null}
            </div>
          </Notice>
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
              <ul className="mt-files mt-git-files">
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
                      <span className="mt-file__path"><bdi dir="ltr">{file.path}</bdi></span>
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
                      aria-label={`暂存 ${file.path}`}
                      title={`暂存 ${file.path}`}
                    >
                      {busy === `stage:${file.path}` ? (
                        <LoaderCircle size={11} className="mt-spin" aria-hidden="true" />
                      ) : <Plus size={15} className="mt-file__action-icon" aria-hidden="true" />}
                      <span>暂存</span>
                    </button>
                    <button
                      type="button"
                      className="mt-mini"
                      onClick={() => unstageFile(file.path)}
                      disabled={busyNow}
                      aria-label={`取消暂存 ${file.path}`}
                      title={`取消暂存 ${file.path}`}
                    >
                      {busy === `unstage:${file.path}` ? (
                        <LoaderCircle size={11} className="mt-spin" aria-hidden="true" />
                      ) : <Minus size={15} className="mt-file__action-icon" aria-hidden="true" />}
                      <span>取消暂存</span>
                    </button>
                  </li>
                ))}
              </ul>
            )}
          </section>

          <section className="mt-card mt-remote-card" aria-label="远端与 PR">
            <div className="mt-card__head">
              <h4 className="mt-title">
                <GitPullRequest size={14} aria-hidden="true" /> 远端与 PR
              </h4>
              {remote && remote.remote ? (
                <Pill tone="blue">{handoffRemoteProviderLabel(remoteView?.provider ?? remote.remote.provider)}</Pill>
              ) : (
                <Pill tone="neutral">仅本地</Pill>
              )}
              <Pill tone="neutral">只读</Pill>
              <span className="mt-grow" />
              {busy === 'refresh' ? <LoaderCircle size={14} className="mt-spin" aria-hidden="true" /> : null}
            </div>
            {remoteError ? <Notice tone="error">{remoteError}</Notice> : null}
            {!remote ? (
              !remoteError ? (
                <p className="mt-muted mt-small">
                  {busy === 'refresh' ? '正在读取远端信息…' : '尚未读取远端信息。'}
                </p>
              ) : null
            ) : !remote.remote ? (
              <>
                <Notice tone="info">仅本地仓库，未配置远端</Notice>
                <p className="mt-muted mt-small">
                  未检测到 git remote（不会自动 fetch 或 push）。当前无法生成 compare 或新建 PR 网页链接，也不代表代码已推送到任何远端。
                </p>
              </>
            ) : (
              <>
                <div className="mt-remote-grid">
                  <div className="mt-remote-row">
                    <span className="mt-meta-text">远端</span>
                    <code className="mt-code">{remote.remote.name}</code>
                    <Pill tone="neutral">{remote.remote.scheme}</Pill>
                    {remote.remotes.length > 1 ? (
                      <span className="mt-muted mt-small">
                        共 {remote.remotes.length} 个远端，优先显示 {remote.remote.name}
                      </span>
                    ) : null}
                  </div>
                  <div className="mt-remote-url">
                    <span className="mt-meta-text">安全地址</span>
                    {remote.remote.url ? (
                      <code className="mt-code" title={remote.remote.url}>
                        {remote.remote.url}
                      </code>
                    ) : (
                      <span className="mt-muted mt-small">
                        地址为非主机 URL、本地路径或含敏感信息，已隐藏
                      </span>
                    )}
                  </div>
                  <div className="mt-remote-row">
                    <span className="mt-meta-text">本地分支</span>
                    <Pill tone="blue">{remote.branch || status.branch || 'HEAD'}</Pill>
                    {remote.detached ? <Pill tone="warn">detached HEAD</Pill> : null}
                    <span className="mt-meta-text">
                      HEAD{' '}
                      <code className="mt-code" title={remote.head}>
                        {remote.head ? remote.head.slice(0, 7) : '（无提交）'}
                      </code>
                    </span>
                  </div>
                  <div className="mt-remote-row">
                    <span className="mt-meta-text">上游分支</span>
                    {remote.upstream ? (
                      <>
                        <code className="mt-code">{remote.upstream}</code>
                        <Pill tone={remote.ahead ? 'warn' : 'ok'}>
                          领先 {remote.ahead ?? '—'}
                        </Pill>
                        <Pill tone={remote.behind ? 'warn' : 'ok'}>
                          落后 {remote.behind ?? '—'}
                        </Pill>
                      </>
                    ) : (
                      <Pill tone="neutral">未设置上游</Pill>
                    )}
                  </div>
                </div>
                {remoteView?.compareUrl || remoteView?.newPrUrl ? (
                  <div className="mt-remote-links">
                    {remoteView.compareUrl ? (
                      <div className="mt-remote-link">
                        <div className="mt-remote-link__meta">
                          <span className="mt-meta-text">
                            Compare（基准 {remoteView.compareBase || 'main'}）
                          </span>
                          <code className="mt-code" title={remoteView.compareUrl}>
                            {remoteView.compareUrl}
                          </code>
                        </div>
                        <div className="mt-remote-link__actions">
                          <button
                            type="button"
                            className="mt-btn"
                            onClick={() => void copyRemoteLink(remoteView.compareUrl!, 'Compare 链接')}
                          >
                            <Copy size={13} aria-hidden="true" />
                            复制链接
                          </button>
                          <button
                            type="button"
                            className="mt-btn"
                            onClick={() => openRemoteLink(remoteView.compareUrl!)}
                            title="仅在你点击时用新标签打开，不会自动请求或推送"
                          >
                            <ExternalLink size={13} aria-hidden="true" />
                            打开页面
                          </button>
                        </div>
                      </div>
                    ) : null}
                    {remoteView.newPrUrl ? (
                      <div className="mt-remote-link">
                        <div className="mt-remote-link__meta">
                          <span className="mt-meta-text">新建 PR / MR 页面（人工确认）</span>
                          <code className="mt-code" title={remoteView.newPrUrl}>
                            {remoteView.newPrUrl}
                          </code>
                        </div>
                        <div className="mt-remote-link__actions">
                          <button
                            type="button"
                            className="mt-btn"
                            onClick={() => void copyRemoteLink(remoteView.newPrUrl!, '新建 PR 链接')}
                          >
                            <Copy size={13} aria-hidden="true" />
                            复制链接
                          </button>
                          <button
                            type="button"
                            className="mt-btn"
                            onClick={() => openRemoteLink(remoteView.newPrUrl!)}
                            title="仅在你点击时用新标签打开；不会自动创建 PR、push 或联网"
                          >
                            <ExternalLink size={13} aria-hidden="true" />
                            打开页面
                          </button>
                        </div>
                      </div>
                    ) : null}
                  </div>
                ) : remote.detached ? (
                  <Notice tone="warn">
                    当前处于 detached HEAD（未位于本地分支），未生成 compare / 新建 PR 链接。
                  </Notice>
                ) : remote.remote.url ? (
                  <Notice tone="warn">
                    当前远端类型或 host/path 不满足安全网页链接条件，未生成 compare / 新建 PR 链接。
                  </Notice>
                ) : (
                  <Notice tone="warn">
                    远端地址不是安全的主机 URL（可能为本地路径或含凭据），已隐藏且不生成 PR 链接。
                  </Notice>
                )}
                <small className="mt-muted">
                  远端信息只读：不会自动 fetch、push、联网或创建 PR。ahead/behind 基于本地跟踪引用（未 fetch），不代表远端实时状态；链接仅在点击时复制或打开。
                </small>
                {remoteView?.compareUrl || remoteView?.newPrUrl ? (
                  <small className="mt-muted">
                    compare 与新建 PR 链接根据真实 remote 地址与当前分支生成，打开后请人工核对基准分支；本工具不会创建或修改 PR。
                  </small>
                ) : null}
              </>
            )}
          </section>

          <section className="mt-card mt-wt-card" aria-label="本地工作树">
            <div className="mt-card__head">
              <h4 className="mt-title">
                <FolderGit2 size={14} aria-hidden="true" /> 本地工作树
              </h4>
              <Pill tone="neutral">{worktrees.length} 个</Pill>
              <Pill tone="neutral">本机 Git</Pill>
              <span className="mt-grow" />
              {busy?.startsWith('worktree') ? (
                <LoaderCircle size={14} className="mt-spin" aria-hidden="true" />
              ) : null}
            </div>
            {worktreesError ? <Notice tone="error">{worktreesError}</Notice> : null}
            {worktrees.length === 0 && !worktreesError ? (
              <p className="mt-muted mt-small">
                {busy === 'refresh' ? '正在读取真实 git worktree 列表…' : '尚未读取本地工作树。'}
              </p>
            ) : null}
            {worktrees.length > 0 ? (
              <ul className="mt-wt-list" aria-label="本地工作树列表">
                {worktrees.map((item) => (
                  <li
                    key={item.id}
                    className="mt-wt-row"
                    data-dirty={item.dirty ? 'true' : undefined}
                    data-main={item.isMain ? 'true' : undefined}
                  >
                    <div className="mt-wt-row__head">
                      <GitBranch size={13} aria-hidden="true" />
                      <Pill tone={item.branch ? 'blue' : 'neutral'}>
                        {item.branch ?? (item.detached ? 'detached HEAD' : 'HEAD')}
                      </Pill>
                      <Pill tone={item.isMain ? 'accent' : item.managed ? 'ok' : 'warn'}>
                        {item.isMain ? '主工作树' : item.managed ? '受控' : '未受控'}
                      </Pill>
                      <Pill tone={item.dirty ? 'warn' : 'ok'}>
                        {item.dirty ? '有未提交' : '干净'}
                      </Pill>
                      {item.inUse ? <Pill tone="danger">使用中</Pill> : null}
                      {item.locked ? <Pill tone="warn">已锁定</Pill> : null}
                      <span className="mt-grow" />
                      <span className="mt-meta-text">
                        HEAD{' '}
                        <code className="mt-code" title={item.head ?? ''}>
                          {item.head ? item.head.slice(0, 7) : '—'}
                        </code>
                      </span>
                    </div>
                    <div className="mt-wt-path">
                      <code className="mt-code" title={item.path}>
                        {item.path}
                      </code>
                    </div>
                    <div className="mt-wt-actions">
                      <button
                        type="button"
                        className="mt-mini"
                        onClick={() => void copyWorktreePath(item)}
                        disabled={busyNow}
                        title="复制工作树绝对路径"
                      >
                        <Copy size={11} aria-hidden="true" />
                        复制路径
                      </button>
                      <button
                        type="button"
                        className="mt-mini"
                        onClick={() => openTerminalForWorktree(item)}
                        disabled={busyNow}
                        title="在终端标签页中打开该工作树（主工作区或受控 linked worktree）"
                      >
                        <Terminal size={11} aria-hidden="true" />
                        打开终端
                      </button>
                      <button
                        type="button"
                        className="mt-mini mt-mini--danger"
                        onClick={() => setWtDelete({ item, force: false })}
                        disabled={busyNow || !item.canDelete || !item.head}
                        title={
                          !item.canDelete
                            ? item.deleteBlockedReason ?? '不能删除该工作树'
                            : item.dirty
                              ? '工作树有未提交改动，需二次确认并显式选择强制删除'
                              : '删除受控 linked worktree（保留分支）'
                        }
                        aria-label={`删除工作树 ${item.branch ?? item.id}`}
                      >
                        <Trash2 size={11} aria-hidden="true" />
                        删除
                      </button>
                    </div>
                    {item.deleteBlockedReason && !item.isMain ? (
                      <small className="mt-muted mt-wt-blocked">{item.deleteBlockedReason}</small>
                    ) : null}
                    {wtDelete?.item.id === item.id ? (
                      <div className="mt-confirm" role="group" aria-label="确认删除本地工作树">
                        <div className="mt-confirm__head">
                          <strong>确认删除工作树 {item.branch ?? item.id}？</strong>
                          <Pill tone="warn">需确认</Pill>
                        </div>
                        <p className="mt-confirm__text">
                          将执行 <code>git worktree remove</code> 删除 <code>{item.path}</code>；
                          分支 <code>{item.branch ?? '（detached）'}</code> 会保留。
                          {item.dirty
                            ? ' 注意：该工作树有未提交改动，强制删除会永久丢弃这些改动，不会自动 force。'
                            : ''}
                        </p>
                        {item.dirty ? (
                          <label className="mt-wt-force">
                            <input
                              type="checkbox"
                              checked={wtDelete.force}
                              onChange={(event) =>
                                setWtDelete((current) =>
                                  current
                                    ? { ...current, force: event.target.checked }
                                    : current,
                                )
                              }
                              disabled={busyNow}
                            />
                            <span>我已知晓会丢弃未提交改动，显式传入 force 强制删除</span>
                          </label>
                        ) : null}
                        <div className="mt-confirm__actions">
                          <button
                            type="button"
                            className="mt-btn"
                            onClick={() => setWtDelete(null)}
                            disabled={busyNow}
                          >
                            取消
                          </button>
                          <button
                            type="button"
                            className="mt-btn mt-btn-danger"
                            onClick={() => void confirmDeleteWorktree()}
                            disabled={busyNow}
                          >
                            {busy === `worktree-delete:${item.id}` ? (
                              <LoaderCircle size={14} className="mt-spin" aria-hidden="true" />
                            ) : (
                              <Trash2 size={14} aria-hidden="true" />
                            )}
                            确认删除
                          </button>
                        </div>
                      </div>
                    ) : null}
                  </li>
                ))}
              </ul>
            ) : null}
            <div className="mt-divider" role="separator" />
            <form className="mt-form mt-form--compact mt-wt-form" onSubmit={(event) => void submitWorktree(event)}>
              <label className="mt-field">
                <span>新分支名称</span>
                <input
                  className="mt-input"
                  value={wtBranch}
                  onChange={(event) => setWtBranch(event.target.value)}
                  placeholder="feature/checkout"
                  aria-label="工作树新分支名称"
                  maxLength={120}
                  disabled={busyNow}
                  autoComplete="off"
                  spellCheck={false}
                />
              </label>
              <label className="mt-field">
                <span>基准 base（可选）</span>
                <input
                  className="mt-input"
                  value={wtBase}
                  onChange={(event) => setWtBase(event.target.value)}
                  placeholder="main / HEAD"
                  aria-label="工作树基准 base"
                  maxLength={128}
                  disabled={busyNow}
                  autoComplete="off"
                  spellCheck={false}
                />
              </label>
              <label className="mt-field">
                <span>名称（可选，决定目录）</span>
                <input
                  className="mt-input"
                  value={wtName}
                  onChange={(event) => setWtName(event.target.value)}
                  placeholder="checkout-wt"
                  aria-label="工作树名称"
                  maxLength={48}
                  disabled={busyNow}
                  autoComplete="off"
                  spellCheck={false}
                />
              </label>
              <div className="mt-form__actions mt-wt-form__actions">
                <button
                  type="submit"
                  className="mt-btn mt-primary"
                  disabled={busyNow || wtBranch.trim().length === 0}
                >
                  {busy === 'worktree-create' ? (
                    <LoaderCircle size={14} className="mt-spin" aria-hidden="true" />
                  ) : (
                    <GitBranchPlus size={14} aria-hidden="true" />
                  )}
                  创建本地工作树
                </button>
              </div>
            </form>
            <small className="mt-muted">
              只列出真实 <code>git worktree list</code> 结果；创建仅落在本项目受控 worktree_root 下，不覆盖已有分支或路径，失败自动清理；删除仅限受控 linked worktree，需二次确认且保留分支，有活动任务/终端或未提交改动时会被拒绝。
              {worktreesRoot ? ` 允许根：${worktreesRoot}` : ''}
            </small>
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

          <section className="mt-card" aria-label="比较">
            <div className="mt-card__head">
              <h4 className="mt-title">
                <GitCompare size={14} aria-hidden="true" /> 比较
              </h4>
              <Pill tone="neutral">只读</Pill>
              <span className="mt-grow" />
              {busy === 'compare' ? <LoaderCircle size={14} className="mt-spin" aria-hidden="true" /> : null}
            </div>
            <form className="mt-compare-form" onSubmit={(event) => void submitCompare(event)}>
              <label className="mt-field">
                <span>基准 base</span>
                <input
                  className="mt-input"
                  value={compareBase}
                  onChange={(event) => setCompareBase(event.target.value)}
                  placeholder="main / HEAD~1 / 提交"
                  aria-label="比较基准 base"
                  maxLength={120}
                  disabled={busyNow}
                  autoComplete="off"
                  spellCheck={false}
                />
              </label>
              <label className="mt-field">
                <span>目标 head</span>
                <input
                  className="mt-input"
                  value={compareHead}
                  onChange={(event) => setCompareHead(event.target.value)}
                  placeholder="feature/checkout / HEAD"
                  aria-label="比较目标 head"
                  maxLength={120}
                  disabled={busyNow}
                  autoComplete="off"
                  spellCheck={false}
                />
              </label>
              <div className="mt-compare-actions">
                <button
                  type="submit"
                  className="mt-btn"
                  disabled={
                    busyNow || compareBase.trim().length === 0 || compareHead.trim().length === 0
                  }
                >
                  {busy === 'compare' ? (
                    <LoaderCircle size={14} className="mt-spin" aria-hidden="true" />
                  ) : (
                    <GitCompare size={14} aria-hidden="true" />
                  )}
                  比较
                </button>
              </div>
            </form>
            <small className="mt-muted">
              支持分支名、HEAD、HEAD~1 或提交哈希；比较只读，不改变工作区与当前分支。
            </small>
            {compareError ? <Notice tone="error">{compareError}</Notice> : null}
            {compareView ? (
              <div className="mt-compare-result" role="region" aria-label="比较结果">
                <div className="mt-compare-summary">
                  <span className="mt-meta-text">
                    <code className="mt-code" title={compareView.base}>
                      {compareView.base}
                    </code>
                    <span aria-hidden="true">→</span>
                    <code className="mt-code" title={compareView.head}>
                      {compareView.head}
                    </code>
                  </span>
                  <Pill tone="neutral">
                    {compareView.data.baseCommit.slice(0, 7)} → {compareView.data.headCommit.slice(0, 7)}
                  </Pill>
                  <Pill tone={compareView.data.commits.length > 0 ? 'warn' : 'ok'}>
                    {compareView.data.commits.length} 个提交
                  </Pill>
                  <Pill tone={compareView.data.files.length > 0 ? 'warn' : 'ok'}>
                    {compareView.data.files.length} 个文件
                  </Pill>
                </div>
                {compareView.data.commits.length > 0 ? (
                  <ul className="mt-commits">
                    {compareView.data.commits.map((commit) => (
                      <li key={commit.hash} className="mt-commit">
                        <code className="mt-commit__hash" title={commit.hash}>
                          {commit.hash.slice(0, 7)}
                        </code>
                        <div className="mt-commit__body">
                          <span className="mt-commit__subject">
                            {commit.subject || '（无提交信息）'}
                          </span>
                          <small className="mt-muted">
                            {commit.author || '未知作者'}
                            {commit.time ? ` · ${formatShortTime(commit.time)}` : ''}
                          </small>
                        </div>
                      </li>
                    ))}
                  </ul>
                ) : (
                  <p className="mt-muted mt-small">两个引用之间没有独有提交。</p>
                )}
                {compareView.data.files.length > 0 ? (
                  <ul className="mt-compare-files" aria-label="比较差异文件">
                    {compareView.data.files.map((file) => (
                      <li
                        key={`${file.oldPath ?? ''}:${file.path}`}
                        className="mt-compare-file"
                      >
                        <FileCode size={13} aria-hidden="true" />
                        <code className="mt-code">{file.path}</code>
                        {file.oldPath ? (
                          <span className="mt-muted">来自 {file.oldPath}</span>
                        ) : null}
                        <Pill tone={fileTone(file.status)}>{fileLabel(file.status)}</Pill>
                      </li>
                    ))}
                  </ul>
                ) : (
                  <p className="mt-muted mt-small">没有文件差异。</p>
                )}
              </div>
            ) : !compareError ? (
              <p className="mt-muted mt-small">输入基准与目标引用后比较提交与文件差异。</p>
            ) : null}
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
            <div className="mt-divider" role="separator" />
            <div className="mt-subsection" aria-label="切换分支">
              <div className="mt-card__head">
                <h4 className="mt-title">
                  <GitBranch size={14} aria-hidden="true" /> 切换分支
                </h4>
                <Pill tone="blue">当前 {status.branch || 'HEAD'}</Pill>
                {switchConfirm ? <Pill tone="warn">等待确认</Pill> : null}
              </div>
              <form className="mt-inline-form" onSubmit={(event) => void submitSwitchRequest(event)}>
                <input
                  className="mt-input"
                  value={switchBranchName}
                  onChange={(event) => {
                    setSwitchBranchName(event.target.value)
                    setSwitchConfirm(null)
                  }}
                  placeholder="目标分支名称，例如 feature/checkout"
                  aria-label="目标分支名称"
                  maxLength={120}
                  disabled={busyNow || Boolean(switchBlockedReason)}
                  autoComplete="off"
                  spellCheck={false}
                  title={switchBlockedReason ?? '输入要切换到的本地分支名称'}
                />
                <button
                  type="submit"
                  className="mt-btn"
                  disabled={
                    busyNow || Boolean(switchBlockedReason) || switchBranchName.trim().length === 0
                  }
                  title={switchBlockedReason ?? '先确认，再切换分支'}
                >
                  {busy === 'switch-check' ? (
                    <LoaderCircle size={14} className="mt-spin" aria-hidden="true" />
                  ) : (
                    <GitBranch size={14} aria-hidden="true" />
                  )}
                  切换分支
                </button>
              </form>
              {switchBlockedReason ? (
                <Notice tone="warn">{switchBlockedReason}</Notice>
              ) : (
                <small className="mt-muted">
                  切换前会再次确认工作区干净且 HEAD、索引摘要未变化；仅执行本地分支切换，不覆盖未提交改动。
                </small>
              )}
              {switchConfirm ? (
                <div className="mt-confirm" role="group" aria-label="确认切换分支">
                  <div className="mt-confirm__head">
                    <strong>确认切换到 {switchConfirm.branch}？</strong>
                    <Pill tone="warn">需确认</Pill>
                  </div>
                  <p className="mt-confirm__text">
                    当前分支 <code>{switchConfirm.fromBranch}</code>（HEAD{' '}
                    <code title={switchConfirm.fromHead}>{switchConfirm.fromHead.slice(0, 7)}</code>
                    ，索引{' '}
                    <code title={switchConfirm.indexDigest}>
                      {switchConfirm.indexDigest.slice(0, 8)}
                    </code>
                    ）将切换到 <code>{switchConfirm.branch}</code>。
                    确认时会重新读取 Git 状态；若工作区变脏或状态变化将取消，不会覆盖未提交改动。
                  </p>
                  <div className="mt-confirm__actions">
                    <button
                      type="button"
                      className="mt-btn"
                      onClick={() => setSwitchConfirm(null)}
                      disabled={busyNow}
                    >
                      取消切换
                    </button>
                    <button
                      type="button"
                      className="mt-btn mt-btn-danger"
                      onClick={() => void confirmBranchSwitch()}
                      disabled={busyNow || dirty || !status.head}
                    >
                      {busy === 'switch' ? (
                        <LoaderCircle size={14} className="mt-spin" aria-hidden="true" />
                      ) : null}
                      确认切换
                    </button>
                  </div>
                </div>
              ) : null}
            </div>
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
