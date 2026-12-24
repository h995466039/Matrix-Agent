import { useCallback, useEffect, useMemo, useRef, useState, type FormEvent } from 'react'
import {
  CircleAlert,
  CircleCheck,
  Copy,
  FileText,
  Folder,
  FolderPlus,
  GitBranch,
  Link2,
  LoaderCircle,
  Network,
  Pencil,
  Play,
  Plug,
  RefreshCw,
  Save,
  Send,
  Server,
  Square,
  Terminal,
  Trash2,
  X,
} from 'lucide-react'
import {
  sshApi,
  sshErrorText,
  sshHostId,
  sshProjectId,
  type SshForward,
  type SshForwardMode,
  type SshFsEntry,
  type SshGitBranchesResult,
  type SshGitStatusResult,
  type SshGitWorktree,
  type SshGitWorktreeListResult,
  type SshHost,
  type SshRemoteProject,
  type SshSession,
  type SshSessionState,
  type SshTask,
  type SshTaskEngine,
  type SshTaskState,
  type SshTestResult,
} from './sshApi'
import './ssh.css'

export interface SshWorkbenchProps {
  /** Pin a host; when omitted the workbench lists hosts and lets the user choose. */
  hostId?: string
  className?: string
}

const TERMINAL_STATE: SshSessionState[] = ['exited', 'canceled', 'closed', 'failed']
const TERMINAL_TASK_STATES: SshTaskState[] = ['completed', 'failed', 'canceled', 'closed', 'lost']
type WorkbenchTab = 'terminal' | 'files' | 'git' | 'forwards' | 'tasks'

const TASK_ENGINE_OPTIONS: Array<{
  value: SshTaskEngine
  label: string
  hint: string
}> = [
  { value: 'pi', label: 'PI', hint: '固定模板：pi --mode json --no-session -p @prompt 临时文件' },
  { value: 'dsh', label: 'DSH', hint: '固定模板：dsh --profile headless --json -（prompt 经 stdin）' },
  { value: 'opencode', label: 'OpenCode', hint: '固定模板：opencode run --format json --auto <prompt 临时文件>' },
  { value: 'git', label: '只读 Git', hint: '固定模板：git --no-pager -C <路径> <只读 args>' },
  { value: 'shell', label: 'Shell 命令', hint: '固定模板：sh <远程临时脚本>（命令文本经 stdin/base64 传递）' },
]

function taskEngineLabel(engine: SshTaskEngine): string {
  return TASK_ENGINE_OPTIONS.find((option) => option.value === engine)?.label ?? engine
}

function isTerminalTaskState(state: SshTaskState | undefined): boolean {
  return state !== undefined && TERMINAL_TASK_STATES.includes(state)
}

function isActiveTaskState(state: SshTaskState | undefined): boolean {
  return state === 'starting' || state === 'running'
}

function taskStateLabel(state: SshTaskState): string {
  switch (state) {
    case 'starting':
      return '启动中'
    case 'running':
      return '运行中'
    case 'completed':
      return '已完成'
    case 'failed':
      return '失败'
    case 'canceled':
      return '已取消'
    case 'closed':
      return '已关闭'
    case 'lost':
      return '状态未知'
  }
}

function taskStateTone(state: SshTaskState): 'idle' | 'busy' | 'ok' | 'warn' | 'error' {
  if (state === 'running') return 'ok'
  if (state === 'starting') return 'busy'
  if (state === 'completed') return 'ok'
  if (state === 'failed' || state === 'lost') return 'error'
  if (state === 'canceled') return 'warn'
  return 'idle'
}

interface OpenRemoteFile {
  root: string
  path: string
  content: string
  original: string
  sha256: string
  size: number
}

function isTerminalState(state: SshSessionState | undefined): boolean {
  return state !== undefined && TERMINAL_STATE.includes(state)
}

function isActiveState(state: SshSessionState | undefined): boolean {
  return state === 'starting' || state === 'running'
}

function stateLabel(state: string): string {
  switch (state) {
    case 'starting':
      return '正在连接'
    case 'running':
      return '已连接'
    case 'exited':
      return '已退出'
    case 'canceled':
      return '已取消'
    case 'closed':
      return '已关闭'
    case 'failed':
      return '连接失败'
    default:
      return '未连接'
  }
}

function stateTone(state: string): 'idle' | 'busy' | 'ok' | 'warn' | 'error' {
  if (state === 'running') return 'ok'
  if (state === 'starting') return 'busy'
  if (state === 'failed') return 'error'
  if (state === 'canceled' || state === 'exited') return 'warn'
  if (state === 'closed') return 'idle'
  return 'idle'
}

function sentence(text: string): string {
  return /[。.!！?？]$/.test(text) ? text : `${text}。`
}

function formatBytes(bytes: number | null | undefined): string {
  if (bytes === null || bytes === undefined || !Number.isFinite(bytes)) return ''
  if (bytes < 1024) return `${bytes} B`
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`
}

function forwardStateLabel(state: string): string {
  switch (state) {
    case 'starting':
      return '启动中'
    case 'active':
      return '转发中'
    case 'stopped':
      return '已停止'
    case 'failed':
      return '失败'
    default:
      return state || '未知'
  }
}

function forwardStateTone(state: string): 'idle' | 'busy' | 'ok' | 'warn' | 'error' {
  if (state === 'active') return 'ok'
  if (state === 'starting') return 'busy'
  if (state === 'failed') return 'error'
  if (state === 'stopped') return 'warn'
  return 'idle'
}

function entryIcon(type: SshFsEntry['type']) {
  if (type === 'dir') return <Folder size={14} aria-hidden="true" />
  if (type === 'symlink') return <Link2 size={14} aria-hidden="true" />
  return <FileText size={14} aria-hidden="true" />
}

function parentRelativePath(relPath: string): string {
  if (!relPath) return ''
  const index = relPath.lastIndexOf('/')
  return index <= 0 ? '' : relPath.slice(0, index)
}

function relativeWorktreePath(root: string, target: string): string | null {
  const base = root.replace(/\/+$/, '')
  if (!base) {
    if (!target.startsWith('/')) return null
    const rel = target.replace(/^\/+/, '').replace(/\/+$/, '')
    return rel || null
  }
  if (target === base || target === `${base}/`) return null
  const prefix = `${base}/`
  if (!target.startsWith(prefix)) return null
  const rel = target.slice(prefix.length).replace(/\/+$/, '')
  if (!rel || rel.split('/').some((segment) => segment === '.' || segment === '..')) return null
  return rel
}

function joinRemotePath(root: string, relative: string): string {
  const base = root.trim().replace(/\/+$/, '')
  const tail = relative.trim().replace(/^\/+/, '').replace(/\/+$/, '')
  if (!base) return tail ? `/${tail}` : '/'
  if (!tail) return base
  return `${base}/${tail}`
}

async function copyTextToClipboard(text: string): Promise<boolean> {
  try {
    if (typeof navigator !== 'undefined' && navigator.clipboard?.writeText) {
      await navigator.clipboard.writeText(text)
      return true
    }
  } catch {
    // fall through to the legacy copy path
  }
  try {
    const area = document.createElement('textarea')
    area.value = text
    area.setAttribute('readonly', '')
    area.style.position = 'fixed'
    area.style.top = '-1000px'
    area.style.opacity = '0'
    document.body.appendChild(area)
    area.select()
    const copied = document.execCommand('copy')
    document.body.removeChild(area)
    return copied
  } catch {
    return false
  }
}

export default function SshWorkbench({ hostId, className }: SshWorkbenchProps = {}) {
  const [hosts, setHosts] = useState<SshHost[]>([])
  const [hostsLoading, setHostsLoading] = useState(false)
  const [hostsError, setHostsError] = useState<string | null>(null)
  const [selectedHostId, setSelectedHostId] = useState('')
  const [testState, setTestState] = useState<{ busy?: boolean; result?: SshTestResult; error?: string }>({})

  const [projects, setProjects] = useState<SshRemoteProject[]>([])
  const [projectsLoading, setProjectsLoading] = useState(false)
  const [projectsError, setProjectsError] = useState<string | null>(null)
  const [selectedProjectId, setSelectedProjectId] = useState('')
  const [projectFormOpen, setProjectFormOpen] = useState(false)
  const [projectName, setProjectName] = useState('')
  const [projectCode, setProjectCode] = useState('')
  const [projectPath, setProjectPath] = useState('')
  const [projectSaving, setProjectSaving] = useState(false)
  const [projectFormError, setProjectFormError] = useState<string | null>(null)
  const [projectDeleteBusy, setProjectDeleteBusy] = useState(false)
  const [confirmDeleteProject, setConfirmDeleteProject] = useState(false)
  const [createdWorktree, setCreatedWorktree] = useState<{ rel: string; remotePath: string } | null>(null)
  const [copyNotice, setCopyNotice] = useState<string | null>(null)

  const [tab, setTab] = useState<WorkbenchTab>('terminal')
  const [session, setSession] = useState<SshSession | null>(null)
  const [sessionId, setSessionId] = useState<string | null>(null)
  const [output, setOutput] = useState('')
  const [input, setInput] = useState('')
  const [connecting, setConnecting] = useState(false)
  const [acting, setActing] = useState<'cancel' | 'close' | 'input' | null>(null)
  const [error, setError] = useState<string | null>(null)

  const [workspaceRoot, setWorkspaceRoot] = useState('')
  const [filePath, setFilePath] = useState('')
  const [fileEntries, setFileEntries] = useState<SshFsEntry[]>([])
  const [fileListRoot, setFileListRoot] = useState('')
  const [fileListLoading, setFileListLoading] = useState(false)
  const [fileListError, setFileListError] = useState<string | null>(null)
  const [fileListTruncated, setFileListTruncated] = useState(false)
  const [openFile, setOpenFile] = useState<OpenRemoteFile | null>(null)
  const [fileOpenLoading, setFileOpenLoading] = useState(false)
  const [fileEditing, setFileEditing] = useState(false)
  const [fileSaving, setFileSaving] = useState(false)
  const [fileError, setFileError] = useState<string | null>(null)
  const [fileNotice, setFileNotice] = useState<string | null>(null)

  const [gitStatus, setGitStatus] = useState<SshGitStatusResult | null>(null)
  const [gitBranches, setGitBranches] = useState<SshGitBranchesResult | null>(null)
  const [gitWorktrees, setGitWorktrees] = useState<SshGitWorktreeListResult | null>(null)
  const [gitLoading, setGitLoading] = useState(false)
  const [gitError, setGitError] = useState<string | null>(null)
  const [gitActionError, setGitActionError] = useState<string | null>(null)
  const [gitActionOk, setGitActionOk] = useState<string | null>(null)
  const [wtPath, setWtPath] = useState('worktrees/')
  const [wtMode, setWtMode] = useState<'new' | 'existing' | 'detached'>('new')
  const [wtBranch, setWtBranch] = useState('')
  const [wtStart, setWtStart] = useState('')
  const [wtBusy, setWtBusy] = useState<'add' | 'remove' | null>(null)
  const [confirmRemove, setConfirmRemove] = useState<string | null>(null)

  const [forwards, setForwards] = useState<SshForward[]>([])
  const [forwardLoading, setForwardLoading] = useState(false)
  const [forwardError, setForwardError] = useState<string | null>(null)
  const [fwdMode, setFwdMode] = useState<SshForwardMode>('local')
  const [fwdLocalPort, setFwdLocalPort] = useState('18080')
  const [fwdRemotePort, setFwdRemotePort] = useState('80')
  const [fwdBusy, setFwdBusy] = useState<string | null>(null)

  const [taskEngine, setTaskEngine] = useState<SshTaskEngine>('pi')
  const [taskPrompt, setTaskPrompt] = useState('')
  const [taskArgs, setTaskArgs] = useState('')
  const [taskRemotePath, setTaskRemotePath] = useState('')
  const [taskWorktreeId, setTaskWorktreeId] = useState('')
  const [task, setTask] = useState<SshTask | null>(null)
  const [taskId, setTaskId] = useState<string | null>(null)
  const [taskOutput, setTaskOutput] = useState('')
  const [taskCreating, setTaskCreating] = useState(false)
  const [taskActing, setTaskActing] = useState<'cancel' | 'close' | null>(null)
  const [taskError, setTaskError] = useState<string | null>(null)

  const cursorRef = useRef(0)
  const sessionIdRef = useRef<string | null>(null)
  const activeRef = useRef(false)
  const pollBusyRef = useRef(false)
  const outputRef = useRef<HTMLPreElement | null>(null)
  const taskCursorRef = useRef(0)
  const taskIdRef = useRef<string | null>(null)
  const taskActiveRef = useRef(false)
  const taskPollBusyRef = useRef(false)
  const taskOutputRef = useRef<HTMLPreElement | null>(null)
  const taskRequestSeq = useRef(0)
  const requestSeq = useRef(0)
  const fileListSeq = useRef(0)
  const fileOpenSeq = useRef(0)
  const gitSeq = useRef(0)
  const forwardSeq = useRef(0)
  const projectSeq = useRef(0)

  const resetTaskView = () => {
    taskRequestSeq.current += 1
    setTask(null)
    setTaskId(null)
    taskIdRef.current = null
    taskCursorRef.current = 0
    taskActiveRef.current = false
    taskPollBusyRef.current = false
    setTaskOutput('')
    setTaskError(null)
    setTaskActing(null)
  }

  const closeActiveTaskForSwitch = () => {
    const id = taskIdRef.current
    if (taskActiveRef.current && id) {
      taskActiveRef.current = false
      void sshApi.closeRemoteTask(id).catch(() => undefined)
    }
  }

  const loadHosts = useCallback(async () => {
    const seq = ++requestSeq.current
    setHostsLoading(true)
    try {
      const result = await sshApi.listSshHosts()
      if (seq !== requestSeq.current) return
      const items = Array.isArray(result.items) ? result.items : []
      setHosts(items)
      setHostsError(null)
      setSelectedHostId((prev) => {
        if (hostId) return hostId
        if (prev && items.some((host) => sshHostId(host) === prev)) return prev
        return items[0] ? sshHostId(items[0]) : ''
      })
    } catch (caught) {
      if (seq !== requestSeq.current) return
      setHostsError(sshErrorText(caught))
    } finally {
      if (seq === requestSeq.current) setHostsLoading(false)
    }
  }, [hostId])

  useEffect(() => {
    void loadHosts()
    return () => {
      requestSeq.current += 1
    }
  }, [loadHosts])

  useEffect(() => {
    if (hostId) setSelectedHostId(hostId)
  }, [hostId])

  const selectedHost = useMemo(() => {
    const id = hostId || selectedHostId
    return hosts.find((host) => sshHostId(host) === id) ?? null
  }, [hostId, hosts, selectedHostId])
  const selectedHostKey = selectedHost ? sshHostId(selectedHost) : ''
  const selectedHostDir = selectedHost?.dir ?? ''

  const loadProjects = useCallback(async (hostKey: string) => {
    if (!hostKey) return
    const seq = ++projectSeq.current
    setProjectsLoading(true)
    setProjectsError(null)
    try {
      const result = await sshApi.listRemoteProjects(hostKey)
      if (seq !== projectSeq.current) return
      const items = Array.isArray(result.items) ? result.items : []
      setProjects(items)
      setSelectedProjectId((prev) =>
        prev && items.some((project) => sshProjectId(project) === prev) ? prev : '',
      )
    } catch (caught) {
      if (seq !== projectSeq.current) return
      setProjectsError(sshErrorText(caught))
      setProjects([])
      setSelectedProjectId('')
    } finally {
      if (seq === projectSeq.current) setProjectsLoading(false)
    }
  }, [])

  const selectedProject = useMemo(() => {
    if (!selectedProjectId) return null
    return (
      projects.find(
        (project) =>
          sshProjectId(project) === selectedProjectId && project.hostId === selectedHostKey,
      ) ?? null
    )
  }, [projects, selectedHostKey, selectedProjectId])
  const selectedProjectKey = selectedProject ? sshProjectId(selectedProject) : ''
  const effectiveRoot = selectedProject ? selectedProject.remotePath : selectedHostDir

  useEffect(() => {
    setTestState({})
    setError(null)
  }, [selectedHostKey])

  // Reset project selection when the host changes, then load that host's projects.
  useEffect(() => {
    projectSeq.current += 1
    closeActiveTaskForSwitch()
    resetTaskView()
    setTaskRemotePath('')
    setTaskWorktreeId('')
    setProjects([])
    setSelectedProjectId('')
    setProjectsError(null)
    setProjectsLoading(false)
    setProjectFormOpen(false)
    setProjectFormError(null)
    setProjectName('')
    setProjectCode('')
    setProjectPath('')
    setProjectDeleteBusy(false)
    setConfirmDeleteProject(false)
    setCreatedWorktree(null)
    setCopyNotice(null)
    if (!selectedHostKey) return
    void loadProjects(selectedHostKey)
    return () => {
      projectSeq.current += 1
    }
  }, [selectedHostKey, loadProjects])

  // Poll incremental terminal output while a session is open.
  useEffect(() => {
    if (!sessionId) return
    let cancelled = false
    let timer: ReturnType<typeof setInterval> | undefined
    const poll = async () => {
      if (cancelled || pollBusyRef.current) return
      pollBusyRef.current = true
      try {
        const snapshot = await sshApi.getSession(sessionId, cursorRef.current)
        if (cancelled) return
        cursorRef.current = snapshot.next
        if (snapshot.output) {
          setOutput((prev) => (prev + snapshot.output).slice(-256_000))
        }
        setSession(snapshot)
        if (isTerminalState(snapshot.state)) {
          activeRef.current = false
          if (timer) clearInterval(timer)
        }
      } catch (caught) {
        if (!cancelled) setError(sshErrorText(caught))
      } finally {
        pollBusyRef.current = false
      }
    }
    void poll()
    timer = setInterval(() => void poll(), 250)
    return () => {
      cancelled = true
      if (timer) clearInterval(timer)
    }
  }, [sessionId])

  // Poll incremental remote task output while a task is open.
  useEffect(() => {
    if (!taskId) return
    let cancelled = false
    let timer: ReturnType<typeof setInterval> | undefined
    const poll = async () => {
      if (cancelled || taskPollBusyRef.current) return
      taskPollBusyRef.current = true
      try {
        const snapshot = await sshApi.getRemoteTask(taskId, taskCursorRef.current)
        if (cancelled) return
        taskCursorRef.current = snapshot.next
        if (snapshot.output) {
          setTaskOutput((prev) => (prev + snapshot.output).slice(-256_000))
        }
        setTask(snapshot)
        if (isTerminalTaskState(snapshot.state)) {
          taskActiveRef.current = false
          if (timer) clearInterval(timer)
        }
      } catch (caught) {
        if (!cancelled) setTaskError(sshErrorText(caught))
      } finally {
        taskPollBusyRef.current = false
      }
    }
    void poll()
    timer = setInterval(() => void poll(), 250)
    return () => {
      cancelled = true
      if (timer) clearInterval(timer)
    }
  }, [taskId])

  // Close active remote sessions/tasks when the workbench unmounts.
  useEffect(
    () => () => {
      if (activeRef.current && sessionIdRef.current) {
        const id = sessionIdRef.current
        activeRef.current = false
        void sshApi.closeSession(id).catch(() => undefined)
      }
      if (taskActiveRef.current && taskIdRef.current) {
        const id = taskIdRef.current
        taskActiveRef.current = false
        void sshApi.closeRemoteTask(id).catch(() => undefined)
      }
    },
    [],
  )

  useEffect(() => {
    const node = outputRef.current
    if (node) node.scrollTop = node.scrollHeight
  }, [output])

  useEffect(() => {
    const node = taskOutputRef.current
    if (node) node.scrollTop = node.scrollHeight
  }, [taskOutput])

  const resetSessionView = () => {
    setSession(null)
    setSessionId(null)
    sessionIdRef.current = null
    cursorRef.current = 0
    activeRef.current = false
    setOutput('')
    setError(null)
  }

  const closeActiveSessionForSwitch = () => {
    const id = sessionIdRef.current
    if (activeRef.current && id) {
      activeRef.current = false
      void sshApi.closeSession(id).catch(() => undefined)
    }
  }

  const selectProject = (nextId: string) => {
    if (nextId === selectedProjectId) return
    closeActiveSessionForSwitch()
    resetSessionView()
    closeActiveTaskForSwitch()
    resetTaskView()
    setSelectedProjectId(nextId)
    setConfirmDeleteProject(false)
    setCreatedWorktree(null)
    setCopyNotice(null)
    setProjectFormOpen(false)
    setProjectFormError(null)
  }

  const submitProject = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault()
    if (!selectedHost || projectSaving) return
    const name = projectName.trim()
    const code = projectCode.trim()
    const remotePath = projectPath.trim()
    if (!name || !code || !remotePath) {
      setProjectFormError('请填写项目名称、项目代码和远程路径。')
      return
    }
    if (!remotePath.startsWith('/') || remotePath.includes('\\')) {
      setProjectFormError('远程路径必须是绝对的 POSIX 路径（以 / 开头，不能包含反斜杠）。')
      return
    }
    setProjectSaving(true)
    setProjectFormError(null)
    setProjectsError(null)
    try {
      const created = await sshApi.createRemoteProject(selectedHostKey, { name, code, remotePath })
      const createdId = sshProjectId(created)
      setProjects((prev) => {
        const rest = prev.filter((project) => sshProjectId(project) !== createdId)
        return [...rest, created].toSorted((left, right) =>
          left.name.localeCompare(right.name, 'zh-Hans-CN'),
        )
      })
      selectProject(createdId)
      setProjectName('')
      setProjectCode('')
      setProjectPath('')
    } catch (caught) {
      setProjectFormError(sshErrorText(caught))
    } finally {
      setProjectSaving(false)
    }
  }

  const deleteSelectedProject = async () => {
    if (!selectedHost || !selectedProject || projectDeleteBusy) return
    if (!confirmDeleteProject) {
      setConfirmDeleteProject(true)
      return
    }
    setProjectDeleteBusy(true)
    setProjectsError(null)
    try {
      await sshApi.deleteRemoteProject(sshProjectId(selectedProject), selectedProject.version)
      closeActiveSessionForSwitch()
      resetSessionView()
      closeActiveTaskForSwitch()
      resetTaskView()
      setSelectedProjectId('')
      setConfirmDeleteProject(false)
      setCreatedWorktree(null)
      setCopyNotice(null)
      setProjects((prev) =>
        prev.filter((project) => sshProjectId(project) !== sshProjectId(selectedProject)),
      )
    } catch (caught) {
      setProjectsError(sshErrorText(caught))
      setConfirmDeleteProject(false)
    } finally {
      setProjectDeleteBusy(false)
    }
  }

  const copyRemotePath = async (remotePath: string) => {
    const copied = await copyTextToClipboard(remotePath)
    setCopyNotice(copied ? `已复制远程路径：${remotePath}` : `复制失败，请手动选择路径：${remotePath}`)
  }

  const openWorktreeInFiles = (relPath: string) => {
    setTab('files')
    setOpenFile(null)
    setFileEditing(false)
    setFileError(null)
    void loadDirectory(relPath, effectiveRoot)
  }

  const testHost = async () => {
    if (!selectedHost || testState.busy) return
    const id = sshHostId(selectedHost)
    setTestState({ busy: true })
    try {
      const result = await sshApi.testSshHost(id, selectedHost.version)
      setTestState({ result })
      if (result.state === 'ok' && result.fingerprint) {
        setHosts((prev) =>
          prev.map((host) => (sshHostId(host) === id ? { ...host, fingerprint: result.fingerprint } : host)),
        )
      }
    } catch (caught) {
      setTestState({ error: sshErrorText(caught) })
    }
  }

  const connect = async () => {
    if (!selectedHost || connecting || isActiveState(session?.state)) return
    const id = sshHostId(selectedHost)
    setConnecting(true)
    setError(null)
    resetSessionView()
    try {
      const created = await sshApi.createShell(id, selectedProjectKey || undefined)
      sessionIdRef.current = created.sessionId
      cursorRef.current = created.next ?? 0
      activeRef.current = isActiveState(created.state)
      setSessionId(created.sessionId)
      setSession(created)
      if (created.output) setOutput(created.output)
    } catch (caught) {
      setError(sshErrorText(caught))
    } finally {
      setConnecting(false)
    }
  }

  const submitInput = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault()
    const id = sessionIdRef.current
    if (!id || !isActiveState(session?.state) || acting) return
    const data = `${input}\n`
    setActing('input')
    setError(null)
    try {
      await sshApi.inputSession(id, data)
      setInput('')
    } catch (caught) {
      setError(sshErrorText(caught))
    } finally {
      setActing(null)
    }
  }

  const cancelSession = async () => {
    const id = sessionIdRef.current
    if (!id || acting) return
    setActing('cancel')
    setError(null)
    try {
      const snapshot = await sshApi.cancelSession(id)
      setSession(snapshot)
      activeRef.current = false
    } catch (caught) {
      setError(sshErrorText(caught))
    } finally {
      setActing(null)
    }
  }

  const closeSession = async () => {
    const id = sessionIdRef.current
    if (!id || acting) return
    setActing('close')
    setError(null)
    try {
      const snapshot = await sshApi.closeSession(id)
      setSession(snapshot)
      activeRef.current = false
    } catch (caught) {
      setError(sshErrorText(caught))
    } finally {
      setActing(null)
    }
  }

  // ----- Remote files ------------------------------------------------------

  const loadDirectory = async (dirPath: string, rootOverride?: string) => {
    if (!selectedHost) return
    const seq = ++fileListSeq.current
    const hostIdValue = sshHostId(selectedHost)
    const projectId = selectedProjectKey
    const root = (rootOverride ?? workspaceRoot).trim()
    setFilePath(dirPath)
    setFileListLoading(true)
    setFileListError(null)
    try {
      const result = await sshApi.listRemoteFiles(hostIdValue, {
        ...(projectId ? { projectId } : root ? { root } : {}),
        ...(dirPath ? { path: dirPath } : {}),
      })
      if (seq !== fileListSeq.current) return
      setFileEntries(result.entries)
      setFileListRoot(result.root)
      setFileListTruncated(result.truncated)
    } catch (caught) {
      if (seq !== fileListSeq.current) return
      setFileListError(sshErrorText(caught))
      setFileEntries([])
      setFileListTruncated(false)
    } finally {
      if (seq === fileListSeq.current) setFileListLoading(false)
    }
  }

  const readRemotePath = async (pathValue: string, rootOverride?: string) => {
    if (!selectedHost) return
    const seq = ++fileOpenSeq.current
    const hostIdValue = sshHostId(selectedHost)
    const projectId = selectedProjectKey
    const root = (rootOverride ?? workspaceRoot).trim()
    setFileOpenLoading(true)
    setFileError(null)
    setFileNotice(null)
    try {
      const result = await sshApi.readRemoteFile(hostIdValue, {
        ...(projectId ? { projectId } : root ? { root } : {}),
        path: pathValue,
      })
      if (seq !== fileOpenSeq.current) return
      setOpenFile({
        root: result.root,
        path: result.path,
        content: result.content,
        original: result.content,
        sha256: result.sha256,
        size: result.size,
      })
      setFileEditing(false)
    } catch (caught) {
      if (seq !== fileOpenSeq.current) return
      setFileError(sshErrorText(caught))
    } finally {
      if (seq === fileOpenSeq.current) setFileOpenLoading(false)
    }
  }

  const openRemoteEntry = async (entry: SshFsEntry) => {
    if (entry.type === 'dir') {
      await loadDirectory(entry.path)
      return
    }
    if (entry.type !== 'file') {
      setFileError('仅支持打开普通文件；符号链接与特殊文件不会被文本预览跟随。')
      return
    }
    await readRemotePath(entry.path)
  }

  const startEditing = () => {
    setFileError(null)
    setFileNotice(null)
    setFileEditing(true)
  }

  const cancelEditing = () => {
    if (!openFile) return
    setOpenFile({ ...openFile, content: openFile.original })
    setFileEditing(false)
    setFileError(null)
  }

  const saveRemoteFile = async () => {
    if (!openFile || !selectedHost || fileSaving) return
    const seq = ++fileOpenSeq.current
    setFileSaving(true)
    setFileError(null)
    setFileNotice(null)
    try {
      const result = await sshApi.writeRemoteFile(sshHostId(selectedHost), {
        ...(selectedProjectKey
          ? { projectId: selectedProjectKey }
          : openFile.root
            ? { root: openFile.root }
            : {}),
        path: openFile.path,
        content: openFile.content,
        expectedSha256: openFile.sha256,
      })
      if (seq !== fileOpenSeq.current) return
      setOpenFile({
        ...openFile,
        content: openFile.content,
        original: openFile.content,
        sha256: result.sha256,
        size: result.size,
      })
      setFileEditing(false)
      setFileNotice(`已原子保存 ${result.path}（${result.size} 字节，SHA-256 ${result.sha256.slice(0, 12)}…）`)
    } catch (caught) {
      if (seq !== fileOpenSeq.current) return
      setFileError(
        `保存失败（未覆盖远端文件）：${sshErrorText(caught)}。如文件已被其他写入修改，请重新读取后再编辑。`,
      )
    } finally {
      if (seq === fileOpenSeq.current) setFileSaving(false)
    }
  }

  // ----- Git worktrees -----------------------------------------------------

  const loadGit = async (rootOverride?: string) => {
    if (!selectedHost) return
    const seq = ++gitSeq.current
    const hostIdValue = sshHostId(selectedHost)
    const root = (rootOverride ?? workspaceRoot).trim()
    const params = selectedProjectKey ? { projectId: selectedProjectKey } : root ? { root } : {}
    setGitLoading(true)
    setGitError(null)
    try {
      const [statusResult, branchResult, worktreeResult] = await Promise.all([
        sshApi.getGitStatus(hostIdValue, params),
        sshApi.getGitBranches(hostIdValue, params),
        sshApi.listGitWorktrees(hostIdValue, params),
      ])
      if (seq !== gitSeq.current) return
      setGitStatus(statusResult)
      setGitBranches(branchResult)
      setGitWorktrees(worktreeResult)
    } catch (caught) {
      if (seq !== gitSeq.current) return
      setGitError(sshErrorText(caught))
      setGitStatus(null)
      setGitBranches(null)
      setGitWorktrees(null)
    } finally {
      if (seq === gitSeq.current) setGitLoading(false)
    }
  }

  const addWorktree = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault()
    if (!selectedHost || wtBusy) return
    const pathValue = wtPath.trim()
    const branchValue = wtBranch.trim()
    const startValue = wtStart.trim()
    if (!pathValue) {
      setGitActionError('请填写工作树相对路径（位于受控根目录内，例如 worktrees/feature）。')
      return
    }
    if (wtMode !== 'detached' && !branchValue) {
      setGitActionError('请填写分支名。')
      return
    }
    setWtBusy('add')
    setGitActionError(null)
    setGitActionOk(null)
    try {
      const root = workspaceRoot.trim()
      const result = await sshApi.addGitWorktree(sshHostId(selectedHost), {
        ...(selectedProjectKey ? { projectId: selectedProjectKey } : root ? { root } : {}),
        path: pathValue,
        mode: wtMode,
        ...(wtMode === 'detached' ? {} : { branch: branchValue }),
        ...(startValue ? { startPoint: startValue } : {}),
      })
      if (!result.ok) {
        setCreatedWorktree(null)
        setGitActionError(
          `git worktree add 失败（exit ${String(result.exitCode ?? result.state)}）：${result.stderr || result.stdout || result.state}`,
        )
      } else {
        const baseRoot = (result.root || gitStatus?.root || workspaceRoot || effectiveRoot).trim()
        const remotePath = joinRemotePath(baseRoot, result.path)
        setCreatedWorktree({ rel: result.path, remotePath })
        setGitActionOk(
          `已创建工作树 ${result.path}（远程路径 ${remotePath}）${result.stdout.trim() ? `：${result.stdout.trim()}` : ''}`,
        )
        setWtPath('worktrees/')
        setWtBranch('')
        setWtStart('')
      }
      await loadGit()
    } catch (caught) {
      setGitActionError(sshErrorText(caught))
    } finally {
      setWtBusy(null)
    }
  }

  const removeWorktree = async (relPath: string) => {
    if (!selectedHost || wtBusy) return
    setWtBusy('remove')
    setGitActionError(null)
    setGitActionOk(null)
    try {
      const root = (gitStatus?.root || workspaceRoot).trim()
      const result = await sshApi.removeGitWorktree(sshHostId(selectedHost), {
        ...(selectedProjectKey ? { projectId: selectedProjectKey } : root ? { root } : {}),
        path: relPath,
        confirm: true,
      })
      if (!result.ok) {
        setGitActionError(
          `git worktree remove 失败（exit ${String(result.exitCode ?? result.state)}，未强制删除）：${result.stderr || result.stdout || result.state}`,
        )
      } else {
        setGitActionOk(`已移除工作树 ${result.path}`)
        if (createdWorktree?.rel === relPath) setCreatedWorktree(null)
      }
      setConfirmRemove(null)
      await loadGit()
    } catch (caught) {
      setGitActionError(sshErrorText(caught))
      setConfirmRemove(null)
    } finally {
      setWtBusy(null)
    }
  }

  // ----- Port forwards -----------------------------------------------------

  const loadForwards = async () => {
    if (!selectedHost) return
    const seq = ++forwardSeq.current
    setForwardLoading(true)
    setForwardError(null)
    try {
      const result = await sshApi.listForwards(sshHostId(selectedHost))
      if (seq !== forwardSeq.current) return
      setForwards(Array.isArray(result.items) ? result.items : [])
    } catch (caught) {
      if (seq !== forwardSeq.current) return
      setForwardError(sshErrorText(caught))
      setForwards([])
    } finally {
      if (seq === forwardSeq.current) setForwardLoading(false)
    }
  }

  const createForward = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault()
    if (!selectedHost || fwdBusy) return
    const localPort = Number(fwdLocalPort)
    const remotePort = Number(fwdRemotePort)
    if (!Number.isInteger(localPort) || localPort < 1 || localPort > 65535) {
      setForwardError('本地端口必须是 1–65535 之间的整数。')
      return
    }
    if (!Number.isInteger(remotePort) || remotePort < 1 || remotePort > 65535) {
      setForwardError('远程端口必须是 1–65535 之间的整数。')
      return
    }
    setFwdBusy('create')
    setForwardError(null)
    try {
      await sshApi.createForward(sshHostId(selectedHost), { mode: fwdMode, localPort, remotePort })
      await loadForwards()
    } catch (caught) {
      setForwardError(sshErrorText(caught))
    } finally {
      setFwdBusy(null)
    }
  }

  const stopForward = async (forwardId: string) => {
    if (fwdBusy) return
    setFwdBusy(forwardId)
    setForwardError(null)
    try {
      await sshApi.deleteForward(forwardId)
      await loadForwards()
    } catch (caught) {
      setForwardError(sshErrorText(caught))
    } finally {
      setFwdBusy(null)
    }
  }

  const openWorktreeInTasks = (worktreePath: string) => {
    setTab('tasks')
    const base = (selectedProject?.remotePath || gitStatus?.root || workspaceRoot || effectiveRoot || '').trim()
    setTaskRemotePath(worktreePath)
    const rel = relativeWorktreePath(base, worktreePath)
    setTaskWorktreeId(
      rel ?? (worktreePath.replace(/\/+$/, '') === base.replace(/\/+$/, '') ? '' : worktreePath),
    )
    setTaskError(null)
    if (selectedHost) void loadGit(effectiveRoot)
  }

  const selectTaskPath = (pathValue: string) => {
    setTaskRemotePath(pathValue)
    const base = (selectedProject?.remotePath || gitStatus?.root || workspaceRoot || effectiveRoot || '').trim()
    const rel = relativeWorktreePath(base, pathValue)
    setTaskWorktreeId(
      rel ?? (pathValue.replace(/\/+$/, '') === base.replace(/\/+$/, '') ? '' : pathValue),
    )
  }

  const startTask = async (event?: FormEvent<HTMLFormElement>) => {
    event?.preventDefault()
    if (!selectedHost || !selectedProject || taskCreating) return
    if (isActiveTaskState(task?.state)) return
    const engine = taskEngine
    const prompt = taskPrompt
    const args = taskArgs.trim() ? taskArgs.trim().split(/\s+/) : []
    if (engine === 'git') {
      if (args.length > 16) {
        setTaskError('只读 Git 参数最多 16 项。')
        return
      }
      if (args.some((arg) => arg.length > 200)) {
        setTaskError('每个 Git 参数最多 200 个字符。')
        return
      }
    } else if (!prompt.trim()) {
      setTaskError(
        engine === 'shell'
          ? '请输入要执行的远程 Shell 命令。'
          : `请输入 ${taskEngineLabel(engine)} 任务描述 / prompt。`,
      )
      return
    } else if (prompt.length > 8000) {
      setTaskError('任务描述不能超过 8000 个字符。')
      return
    }
    const remotePath = taskRemotePath.trim() || selectedProject.remotePath
    if (!remotePath.startsWith('/') || remotePath.includes('\\')) {
      setTaskError('远程路径必须是绝对 POSIX 路径（以 / 开头，不含反斜杠）。')
      return
    }
    closeActiveTaskForSwitch()
    taskRequestSeq.current += 1
    const seq = taskRequestSeq.current
    taskIdRef.current = null
    taskCursorRef.current = 0
    taskActiveRef.current = false
    setTaskId(null)
    setTask(null)
    setTaskOutput('')
    setTaskError(null)
    setTaskActing(null)
    setTaskCreating(true)
    try {
      const created = await sshApi.createRemoteTask(selectedProjectKey, {
        engine,
        remotePath,
        ...(taskWorktreeId.trim() ? { worktreeId: taskWorktreeId.trim() } : {}),
        ...(engine === 'git' ? { args } : { prompt }),
      })
      if (seq !== taskRequestSeq.current) {
        if (isActiveTaskState(created.state)) {
          void sshApi.closeRemoteTask(created.taskId).catch(() => undefined)
        }
        return
      }
      taskIdRef.current = created.taskId
      taskCursorRef.current = created.next ?? 0
      taskActiveRef.current = isActiveTaskState(created.state)
      setTaskId(created.taskId)
      setTask(created)
      setTaskOutput(created.output ?? '')
    } catch (caught) {
      if (seq === taskRequestSeq.current) setTaskError(sshErrorText(caught))
    } finally {
      if (seq === taskRequestSeq.current) setTaskCreating(false)
    }
  }

  const restartTask = () => {
    if (taskCreating || isActiveTaskState(task?.state)) return
    void startTask()
  }

  const cancelTask = async () => {
    const id = taskIdRef.current
    if (!id || taskActing) return
    setTaskActing('cancel')
    setTaskError(null)
    try {
      const snapshot = await sshApi.cancelRemoteTask(id)
      taskActiveRef.current = false
      setTask(snapshot)
    } catch (caught) {
      setTaskError(sshErrorText(caught))
    } finally {
      setTaskActing(null)
    }
  }

  const closeTask = async () => {
    const id = taskIdRef.current
    if (!id || taskActing) return
    setTaskActing('close')
    setTaskError(null)
    try {
      const snapshot = await sshApi.closeRemoteTask(id)
      taskActiveRef.current = false
      setTask(snapshot)
    } catch (caught) {
      setTaskError(sshErrorText(caught))
    } finally {
      setTaskActing(null)
    }
  }

  const selectTab = (next: WorkbenchTab) => {
    setTab(next)
    if (!selectedHost) return
    if (next === 'files') void loadDirectory(filePath, effectiveRoot)
    else if (next === 'git') void loadGit(effectiveRoot)
    else if (next === 'forwards') void loadForwards()
    else if (next === 'tasks') void loadGit(effectiveRoot)
  }

  // Reset the workspace slice when the chosen host/project/root changes; load the active tab.
  useEffect(() => {
    closeActiveTaskForSwitch()
    resetTaskView()
    setTaskRemotePath(effectiveRoot)
    setTaskWorktreeId('')
    setWorkspaceRoot(effectiveRoot)
    setFilePath('')
    setFileEntries([])
    setFileListRoot('')
    setFileListError(null)
    setFileListTruncated(false)
    setFileListLoading(false)
    setOpenFile(null)
    setFileEditing(false)
    setFileSaving(false)
    setFileOpenLoading(false)
    setFileError(null)
    setFileNotice(null)
    setGitStatus(null)
    setGitBranches(null)
    setGitWorktrees(null)
    setGitError(null)
    setGitActionError(null)
    setGitActionOk(null)
    setGitLoading(false)
    setConfirmRemove(null)
    setWtPath('worktrees/')
    setWtBranch('')
    setWtStart('')
    setCreatedWorktree(null)
    setCopyNotice(null)
    setForwards([])
    setForwardError(null)
    setForwardLoading(false)
    if (!selectedHost) return
    if (tab === 'files') void loadDirectory('', effectiveRoot)
    else if (tab === 'git') void loadGit(effectiveRoot)
    else if (tab === 'forwards') void loadForwards()
    else if (tab === 'tasks') void loadGit(effectiveRoot)
    // Intentionally keyed by host/project/root identity; manual root edits load on action.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [selectedHostKey, selectedHostDir, selectedProjectKey, effectiveRoot])

  const state = session?.state ?? (connecting ? 'starting' : error ? 'failed' : 'idle')
  const active = isActiveState(session?.state)
  const limitation =
    session?.limitation ??
    '基于系统 OpenSSH 客户端的无 PTY 管道模式：仅支持按行输入与文本流输出，不支持 vim/top 等全屏交互、窗口调整或本地回显。'

  const emptyOutputText = (() => {
    if (output.length > 0) return ''
    if (session) {
      const exit =
        session.exitCode !== null && session.exitCode !== undefined
          ? `（退出码 ${session.exitCode}）`
          : ''
      const signal = session.signal ? `（信号 ${session.signal}）` : ''
      const reason = session.reason ? `：${session.reason}` : ''
      switch (session.state) {
        case 'starting':
          return '正在连接…（等待 SSH 子进程建立会话）'
        case 'running':
          return '等待远程输出…（会话已建立，尚无 stdout/stderr）'
        case 'exited':
          return `${sentence(`SSH 会话已退出${exit}${signal}${reason}`)}可点击「连接 / 新会话」重试；当前没有收到远程输出。`
        case 'failed':
          return `${sentence(`SSH 连接失败${reason}${exit}${signal}`)}请检查主机、凭据与网络后点击「连接 / 新会话」重试；当前没有收到远程输出。`
        case 'canceled':
          return `${sentence(`SSH 会话已取消${reason}`)}可点击「连接 / 新会话」重试；当前没有收到远程输出。`
        case 'closed':
          return `${sentence(`SSH 会话已关闭${exit}${signal}${reason}`)}可点击「连接 / 新会话」重试；当前没有收到远程输出。`
      }
    }
    if (error) {
      return `${sentence(`SSH 连接失败：${error}`)}请检查主机、凭据与网络后点击「连接 / 新会话」重试。`
    }
    if (connecting) return '正在连接 SSH 主机…'
    return '尚未连接。选择主机后点击「连接 / 新会话」；输出仅来自真实 ssh 子进程，不会伪造。'
  })()

  const workspaceRootPlaceholder = selectedProject
    ? `项目远程路径 ${selectedProject.remotePath}`
    : selectedHost?.dir
      ? `留空使用主机默认目录 ${selectedHost.dir}`
      : '例如 /srv/app（主机未配置默认目录时必须填写）'
  const gitRootBase = (gitStatus?.root || workspaceRoot || effectiveRoot).trim()
  const canUseWorkspace = Boolean(selectedHost)

  const taskActive = isActiveTaskState(task?.state)
  const taskEngineOption =
    TASK_ENGINE_OPTIONS.find((option) => option.value === taskEngine) ?? TASK_ENGINE_OPTIONS[0]!
  const taskKnownPaths = new Set<string>(
    [selectedProject?.remotePath ?? '', ...(gitWorktrees?.items ?? []).map((item) => item.path)].filter(
      (value): value is string => Boolean(value),
    ),
  )
  const taskPathSelectValue = taskKnownPaths.has(taskRemotePath) ? taskRemotePath : ''
  const taskEmptyText = (() => {
    if (taskOutput.length > 0) return ''
    if (task) {
      const exit =
        task.exitCode !== null && task.exitCode !== undefined ? `（退出码 ${task.exitCode}）` : ''
      const reason = task.reason ? `：${task.reason}` : ''
      switch (task.state) {
        case 'starting':
          return '正在建立远程 SSH 任务进程并等待固定脚本启动…'
        case 'running':
          return '远程任务已启动，等待真实远端输出…'
        case 'completed':
          return `${sentence(`远程任务已完成${exit}${reason}`)}当前没有收到远端输出。`
        case 'failed':
          return `${sentence(`远程任务失败${exit}${reason}`)}可在上方调整后点击「重新开始」。`
        case 'canceled':
          return `${sentence(`远程任务已取消${reason}`)}可点击「重新开始」再次启动。`
        case 'closed':
          return `${sentence(`远程任务已关闭${reason}`)}可点击「重新开始」再次启动。`
        case 'lost':
          return `${sentence(`远程任务状态未知（服务重启或所属资源已变化）${reason}`)}不会伪装为运行中。`
      }
    }
    if (taskCreating) return '正在创建远程任务并发送固定 stdin 配置…'
    if (taskError) return `无法启动远程任务：${taskError}`
    if (!selectedProject) {
      return '请先在上方「远程项目」中选择一个远程项目；远程 SSH 任务只能在受控项目根目录及其 Git 工作树中运行。'
    }
    return '尚未启动远程任务。选择引擎并输入任务描述 / 命令后点击「启动远程任务」；输出仅来自真实 SSH 远程进程，不会伪造。'
  })()

  return (
    <section className={`ssh-workbench mt${className ? ` ${className}` : ''}`} aria-label="SSH 远程终端工作台">
      <div className="mt-bar ssh-workbench__bar">
        <Terminal size={15} aria-hidden="true" />
        <strong className="ssh-workbench__title">远程终端</strong>
        {hostId ? (
          <span className="ssh-workbench__fixed-host">
            <Server size={13} aria-hidden="true" />
            {selectedHost
              ? `${selectedHost.name} · ${selectedHost.user}@${selectedHost.address}:${selectedHost.port}`
              : hostId}
          </span>
        ) : (
          <label className="mt-pick ssh-workbench__pick">
            <Server size={13} aria-hidden="true" />
            <span className="mt-sr-only">选择 SSH 主机</span>
            <select
              className="mt-select"
              aria-label="选择 SSH 主机"
              value={selectedHostId}
              onChange={(event) => setSelectedHostId(event.target.value)}
              disabled={active || connecting || hostsLoading}
            >
              {hosts.length === 0 ? <option value="">没有 SSH 主机</option> : null}
              {hosts.map((host) => (
                <option key={sshHostId(host)} value={sshHostId(host)}>
                  {host.name} · {host.user}@{host.address}:{host.port}
                </option>
              ))}
            </select>
          </label>
        )}
        <span className="mt-grow" />
        <button type="button" className="mt-btn" onClick={() => void loadHosts()} disabled={hostsLoading || active}>
          <RefreshCw size={14} className={hostsLoading ? 'mt-spin' : undefined} aria-hidden="true" /> 刷新主机
        </button>
        <button
          type="button"
          className="mt-btn"
          onClick={() => void testHost()}
          disabled={!selectedHost || Boolean(testState.busy) || hostsLoading}
        >
          {testState.busy ? (
            <LoaderCircle size={14} className="mt-spin" aria-hidden="true" />
          ) : (
            <Plug size={14} aria-hidden="true" />
          )}
          {testState.busy ? '测试中…' : '测试连接'}
        </button>
        <button
          type="button"
          className="mt-btn mt-primary"
          onClick={() => void connect()}
          disabled={!selectedHost || connecting || active || session?.state === 'starting'}
        >
          {connecting ? (
            <LoaderCircle size={14} className="mt-spin" aria-hidden="true" />
          ) : (
            <Terminal size={14} aria-hidden="true" />
          )}
          {connecting ? '连接中…' : active ? '会话进行中' : '连接 / 新会话'}
        </button>
      </div>

      <div className="ssh-workbench__status">
        <span className={`ssh-state-pill is-${stateTone(state)}`} role="status">
          {state === 'starting' || state === 'running' ? (
            <LoaderCircle size={12} className={state === 'starting' ? 'mt-spin' : undefined} aria-hidden="true" />
          ) : null}
          {stateLabel(state)}
        </span>
        {selectedHost ? (
          <span className="ssh-workbench__hostmeta">
            <code>
              {selectedHost.user}@{selectedHost.address}:{selectedHost.port}
            </code>
            <span>{selectedHost.auth === 'key' ? '受控私钥' : 'SSH Agent'}</span>
            <span>{selectedHost.fingerprint ? `指纹 ${selectedHost.fingerprint}` : '尚未固定指纹'}</span>
          </span>
        ) : (
          <span className="ssh-workbench__hostmeta">请选择或先在「设置 → SSH 主机」添加主机。</span>
        )}
        {session ? (
          <span className="ssh-workbench__sessionmeta">
            <code>{session.sessionId}</code>
            {session.exitCode !== null && session.exitCode !== undefined ? <span>exit {session.exitCode}</span> : null}
            {session.reason ? <span>{session.reason}</span> : null}
          </span>
        ) : null}
      </div>

      {hostsError ? (
        <div className="ssh-workbench__notice is-error" role="alert">
          <CircleAlert size={14} aria-hidden="true" />
          <span>{hostsError}</span>
        </div>
      ) : null}
      {error ? (
        <div className="ssh-workbench__notice is-error" role="alert">
          <CircleAlert size={14} aria-hidden="true" />
          <span>{error}</span>
        </div>
      ) : null}
      {testState.error ? (
        <div className="ssh-workbench__notice is-error" role="alert">
          <CircleAlert size={14} aria-hidden="true" />
          <span>测试请求失败：{testState.error}</span>
        </div>
      ) : testState.result ? (
        <div
          className={`ssh-workbench__notice is-${
            testState.result.state === 'ok' ? 'ok' : testState.result.state === 'blocked' ? 'warn' : 'error'
          }`}
          role={testState.result.state === 'ok' ? 'status' : 'alert'}
        >
          {testState.result.state === 'ok' ? (
            <CircleCheck size={14} aria-hidden="true" />
          ) : (
            <CircleAlert size={14} aria-hidden="true" />
          )}
          <span>
            {testState.result.state === 'ok'
              ? '连接测试通过'
              : testState.result.state === 'blocked'
                ? '连接已阻断'
                : '连接测试失败'}
            {' · '}
            {testState.result.latencyMs}ms
            {testState.result.fingerprint ? ` · 指纹 ${testState.result.fingerprint}` : ''}
            {testState.result.reason ? ` · ${testState.result.reason}` : ''}
          </span>
        </div>
      ) : null}

      {selectedHost ? (
        <section className="ssh-projects" aria-label="远程项目">
          <div className="ssh-projects__head">
            <FolderPlus size={14} aria-hidden="true" />
            <strong className="ssh-projects__title">远程项目</strong>
            <label className="ssh-projects__pick">
              <span className="mt-sr-only">选择远程项目</span>
              <select
                className="mt-select"
                aria-label="选择远程项目"
                value={selectedProjectKey}
                onChange={(event) => selectProject(event.target.value)}
                disabled={projectsLoading || projectDeleteBusy}
              >
                <option value="">不指定项目（使用主机默认目录）</option>
                {projects.map((project) => (
                  <option key={sshProjectId(project)} value={sshProjectId(project)}>
                    {project.name} · {project.code}
                    {project.defaultBranch ? ` · ${project.defaultBranch}` : ''}
                  </option>
                ))}
              </select>
            </label>
            <span className="mt-grow" />
            <button
              type="button"
              className="mt-btn"
              onClick={() => selectedHostKey && void loadProjects(selectedHostKey)}
              disabled={projectsLoading || !selectedHostKey}
            >
              <RefreshCw
                size={14}
                className={projectsLoading ? 'mt-spin' : undefined}
                aria-hidden="true"
              />{' '}
              刷新项目
            </button>
            <button
              type="button"
              className="mt-btn"
              onClick={() => {
                setProjectFormOpen((open) => !open)
                setProjectFormError(null)
              }}
              disabled={projectsLoading || projectDeleteBusy}
              aria-expanded={projectFormOpen}
            >
              <FolderPlus size={14} aria-hidden="true" /> {projectFormOpen ? '收起表单' : '添加项目'}
            </button>
            {selectedProject ? (
              <button
                type="button"
                className={`mt-btn${confirmDeleteProject ? ' mt-btn-danger' : ''}`}
                onClick={() => void deleteSelectedProject()}
                onBlur={() => {
                  if (!projectDeleteBusy) setConfirmDeleteProject(false)
                }}
                disabled={projectDeleteBusy}
                title={
                  confirmDeleteProject
                    ? '再次点击确认删除该项目（活动项目终端会被关闭）'
                    : '删除当前选中的远程项目'
                }
              >
                {projectDeleteBusy ? (
                  <LoaderCircle size={14} className="mt-spin" aria-hidden="true" />
                ) : (
                  <Trash2 size={14} aria-hidden="true" />
                )}
                {confirmDeleteProject ? '确认删除项目' : '删除项目'}
              </button>
            ) : null}
          </div>

          {projectsError ? (
            <div className="ssh-workbench__notice is-error" role="alert">
              <CircleAlert size={14} aria-hidden="true" />
              <span>远程项目请求失败：{projectsError}</span>
            </div>
          ) : null}

          {selectedProject ? (
            <div className="ssh-projects__meta">
              <code className="ssh-projects__path">{selectedProject.remotePath}</code>
              <span>
                默认分支 {selectedProject.defaultBranch ?? '（detached / 未提交）'}
              </span>
              {selectedProject.status ? (
                <span
                  className={`ssh-state-pill is-${
                    selectedProject.status.ok
                      ? selectedProject.status.clean
                        ? 'ok'
                        : 'warn'
                      : 'error'
                  }`}
                >
                  {selectedProject.status.clean
                    ? '工作区干净'
                    : `${selectedProject.status.changes.length} 项变更`}
                </span>
              ) : null}
              <span>文件 / Git / 终端 / 工作树均以此项目路径为根</span>
            </div>
          ) : (
            <div className="ssh-projects__hint">
              未选择项目时沿用主机默认目录 {selectedHost.dir || '（未配置）'}；选择项目后文件、Git 工作树和终端均以项目远程路径为根。
            </div>
          )}

          {projectFormOpen ? (
            <form className="ssh-project-form" onSubmit={(event) => void submitProject(event)}>
              <label className="ssh-root-field">
                <span>项目名称 *</span>
                <input
                  className="mt-input"
                  value={projectName}
                  onChange={(event) => setProjectName(event.target.value)}
                  placeholder="例如 主服务"
                  aria-label="项目名称"
                  disabled={projectSaving}
                  autoComplete="off"
                  spellCheck={false}
                />
              </label>
              <label className="ssh-root-field">
                <span>项目代码 *</span>
                <input
                  className="mt-input"
                  value={projectCode}
                  onChange={(event) => setProjectCode(event.target.value)}
                  placeholder="例如 app"
                  aria-label="项目代码"
                  disabled={projectSaving}
                  autoComplete="off"
                  spellCheck={false}
                />
              </label>
              <label className="ssh-root-field ssh-project-form__path">
                <span>远程路径（绝对 POSIX 路径）*</span>
                <input
                  className="mt-input"
                  value={projectPath}
                  onChange={(event) => setProjectPath(event.target.value)}
                  placeholder={
                    selectedHost.dir
                      ? `例如 ${selectedHost.dir.replace(/\/+$/, '')}/app（需位于主机目录下）`
                      : '例如 /srv/app'
                  }
                  aria-label="项目远程路径"
                  disabled={projectSaving}
                  autoComplete="off"
                  spellCheck={false}
                />
              </label>
              <button
                type="submit"
                className="mt-btn mt-primary"
                disabled={projectSaving || !selectedHostKey}
              >
                {projectSaving ? (
                  <LoaderCircle size={14} className="mt-spin" aria-hidden="true" />
                ) : (
                  <FolderPlus size={14} aria-hidden="true" />
                )}
                {projectSaving ? '校验远程仓库中…' : '创建并校验项目'}
              </button>
              <button
                type="button"
                className="mt-btn"
                onClick={() => {
                  setProjectFormOpen(false)
                  setProjectFormError(null)
                  setProjectName('')
                  setProjectCode('')
                  setProjectPath('')
                }}
                disabled={projectSaving}
              >
                取消
              </button>
              {projectFormError ? (
                <div className="ssh-workbench__notice is-error ssh-project-form__error" role="alert">
                  <CircleAlert size={14} aria-hidden="true" />
                  <span>项目校验失败：{projectFormError}</span>
                </div>
              ) : null}
              <div className="ssh-field-hint ssh-project-form__hint">
                创建时会通过固定 SSH 脚本校验远程路径存在、位于主机目录内且是真实 Git
                仓库根目录，并返回默认分支与真实 status 摘要。
              </div>
            </form>
          ) : null}
        </section>
      ) : null}

      <div className="ssh-tabs" role="tablist" aria-label="SSH 工作区视图">
        <button
          type="button"
          role="tab"
          aria-selected={tab === 'terminal'}
          className={`ssh-tab${tab === 'terminal' ? ' is-active' : ''}`}
          onClick={() => selectTab('terminal')}
        >
          <Terminal size={13} aria-hidden="true" /> 远程终端
        </button>
        <button
          type="button"
          role="tab"
          aria-selected={tab === 'tasks'}
          className={`ssh-tab${tab === 'tasks' ? ' is-active' : ''}`}
          onClick={() => selectTab('tasks')}
        >
          <Play size={13} aria-hidden="true" /> 运行任务
          {taskActive ? <span className="ssh-tab__dot" aria-label="远程任务运行中" /> : null}
        </button>
        <button
          type="button"
          role="tab"
          aria-selected={tab === 'files'}
          className={`ssh-tab${tab === 'files' ? ' is-active' : ''}`}
          onClick={() => selectTab('files')}
        >
          <Folder size={13} aria-hidden="true" /> 远程文件
          {openFile && fileEditing ? <span className="ssh-tab__dot" aria-label="有未保存编辑" /> : null}
        </button>
        <button
          type="button"
          role="tab"
          aria-selected={tab === 'git'}
          className={`ssh-tab${tab === 'git' ? ' is-active' : ''}`}
          onClick={() => selectTab('git')}
        >
          <GitBranch size={13} aria-hidden="true" /> Git 工作树
        </button>
        <button
          type="button"
          role="tab"
          aria-selected={tab === 'forwards'}
          className={`ssh-tab${tab === 'forwards' ? ' is-active' : ''}`}
          onClick={() => selectTab('forwards')}
        >
          <Network size={13} aria-hidden="true" /> 端口转发
          {forwards.filter((forward) => forward.state === 'active').length > 0 ? (
            <span className="ssh-tab__count">
              {forwards.filter((forward) => forward.state === 'active').length}
            </span>
          ) : null}
        </button>
      </div>

      {tab === 'terminal' ? (
        <div className="ssh-workbench__panel ssh-workbench__panel--terminal" role="tabpanel" aria-label="远程终端">
          <pre className="ssh-terminal" ref={outputRef} aria-live="polite" aria-label="远程终端输出">
            {output.length > 0 ? output : emptyOutputText}
          </pre>

          <div className="ssh-workbench__limitation" role="note">
            {limitation} 连接测试固定 <code>StrictHostKeyChecking=yes</code>、<code>BatchMode=yes</code>，需先由受控{' '}
            <code>known_hosts</code> 确认主机密钥；不支持明文密码。
          </div>

          <form className="ssh-terminal-input" onSubmit={(event) => void submitInput(event)}>
            <span className="ssh-terminal-input__prompt" aria-hidden="true">
              &gt;
            </span>
            <input
              className="mt-input ssh-terminal-input__field"
              value={input}
              onChange={(event) => setInput(event.target.value)}
              placeholder={active ? '输入远程命令后回车发送（按行写入 ssh stdin）' : '会话未运行'}
              aria-label="远程终端输入"
              disabled={!active || acting !== null}
              autoComplete="off"
              spellCheck={false}
            />
            <button type="submit" className="mt-btn" disabled={!active || acting !== null || input.length === 0}>
              {acting === 'input' ? (
                <LoaderCircle size={14} className="mt-spin" aria-hidden="true" />
              ) : (
                <Send size={14} aria-hidden="true" />
              )}
              发送
            </button>
            <button
              type="button"
              className="mt-btn mt-btn-danger"
              onClick={() => void cancelSession()}
              disabled={!sessionId || !active || acting !== null}
              title="终止本地 ssh 进程并取消会话"
            >
              {acting === 'cancel' ? (
                <LoaderCircle size={14} className="mt-spin" aria-hidden="true" />
              ) : (
                <Square size={13} aria-hidden="true" />
              )}
              取消
            </button>
            <button
              type="button"
              className="mt-btn"
              onClick={() => void closeSession()}
              disabled={!sessionId || !active || acting !== null}
              title="关闭 ssh stdin 并断开当前会话"
            >
              {acting === 'close' ? (
                <LoaderCircle size={14} className="mt-spin" aria-hidden="true" />
              ) : (
                <X size={14} aria-hidden="true" />
              )}
              断开
            </button>
          </form>
        </div>
      ) : null}

      {tab === 'files' ? (
        <div className="ssh-workbench__panel ssh-workspace" role="tabpanel" aria-label="远程文件">
          <div className="ssh-workspace-toolbar">
            <label className="ssh-root-field">
              <span>项目根目录</span>
              <input
                className="mt-input"
                value={workspaceRoot}
                onChange={(event) => setWorkspaceRoot(event.target.value)}
                placeholder={workspaceRootPlaceholder}
                aria-label="远程项目根目录"
                disabled={!canUseWorkspace || fileSaving || Boolean(selectedProject)}
                title={
                  selectedProject
                    ? '已选择远程项目：根目录固定为该项目的远程路径'
                    : '未选择项目时使用主机默认目录或此处填写的根目录'
                }
                autoComplete="off"
                spellCheck={false}
              />
            </label>
            <button
              type="button"
              className="mt-btn"
              onClick={() => void loadDirectory(filePath, workspaceRoot)}
              disabled={!canUseWorkspace || fileListLoading}
            >
              <RefreshCw size={14} className={fileListLoading ? 'mt-spin' : undefined} aria-hidden="true" /> 刷新目录
            </button>
          </div>
          {!canUseWorkspace ? (
            <div className="ssh-workspace-empty">请先选择一台 SSH 主机；远程文件操作仅通过受控 root 目录进行。</div>
          ) : (
            <>
              {fileListError ? (
                <div className="ssh-workbench__notice is-error" role="alert">
                  <CircleAlert size={14} aria-hidden="true" />
                  <span>读取远端目录失败：{fileListError}</span>
                </div>
              ) : null}
              <div className="ssh-files">
                <div className="ssh-files__browser">
                  <div className="ssh-files__crumb">
                    <button
                      type="button"
                      className="mt-btn"
                      onClick={() => void loadDirectory(parentRelativePath(filePath), workspaceRoot)}
                      disabled={!filePath || fileListLoading}
                      title="返回上一级目录"
                    >
                      上级目录
                    </button>
                    <code className="ssh-files__path">/{filePath}</code>
                    {fileListRoot ? (
                      <span className="ssh-files__root" title="后端实际使用的受控根目录">
                        根 {fileListRoot}
                      </span>
                    ) : null}
                  </div>
                  <div className="ssh-files__list" role="list" aria-label="远程目录条目">
                    {fileListLoading ? (
                      <div className="ssh-workspace-empty">
                        <LoaderCircle size={14} className="mt-spin" aria-hidden="true" /> 正在读取远程目录…
                      </div>
                    ) : fileEntries.length === 0 ? (
                      <div className="ssh-workspace-empty">目录为空。</div>
                    ) : (
                      fileEntries.map((entry) => (
                        <button
                          key={entry.path}
                          type="button"
                          role="listitem"
                          className={`ssh-file-entry is-${entry.type}${
                            openFile?.path === entry.path ? ' is-selected' : ''
                          }`}
                          onClick={() => void openRemoteEntry(entry)}
                          title={entry.type === 'symlink' ? '符号链接仅显示，不跟随读取' : `打开 ${entry.path}`}
                        >
                          {entryIcon(entry.type)}
                          <span className="ssh-file-entry__name">{entry.name}</span>
                          <span className="ssh-file-entry__meta">
                            {entry.type === 'dir'
                              ? '目录'
                              : entry.type === 'symlink'
                                ? '链接'
                                : entry.type === 'file'
                                  ? formatBytes(entry.size)
                                  : '其他'}
                          </span>
                        </button>
                      ))
                    )}
                  </div>
                  {fileListTruncated ? (
                    <div className="ssh-files__truncated">目录条目超过显示上限，仅列出前一部分。</div>
                  ) : null}
                </div>

                <div className="ssh-files__preview">
                  {fileOpenLoading ? (
                    <div className="ssh-workspace-empty">
                      <LoaderCircle size={14} className="mt-spin" aria-hidden="true" /> 正在读取远程文件…
                    </div>
                  ) : !openFile ? (
                    <div className="ssh-workspace-empty">
                      从左侧选择普通文件进行只读预览或编辑；文件内容不会进入 ssh 命令行参数。
                    </div>
                  ) : (
                    <>
                      <div className="ssh-file-editor__head">
                        <FileText size={14} aria-hidden="true" />
                        <strong className="ssh-file-editor__name">{openFile.path}</strong>
                        <span className="ssh-file-editor__meta">
                          {formatBytes(openFile.size)} · SHA-256 {openFile.sha256.slice(0, 12)}…
                        </span>
                        <span className="mt-grow" />
                        {fileEditing ? (
                          <>
                            <button
                              type="button"
                              className="mt-btn mt-primary"
                              onClick={() => void saveRemoteFile()}
                              disabled={fileSaving}
                            >
                              {fileSaving ? (
                                <LoaderCircle size={14} className="mt-spin" aria-hidden="true" />
                              ) : (
                                <Save size={14} aria-hidden="true" />
                              )}
                              {fileSaving ? '保存中…' : '保存'}
                            </button>
                            <button
                              type="button"
                              className="mt-btn"
                              onClick={cancelEditing}
                              disabled={fileSaving}
                            >
                              取消编辑
                            </button>
                          </>
                        ) : (
                          <>
                            <button
                              type="button"
                              className="mt-btn"
                              onClick={startEditing}
                              disabled={fileOpenLoading}
                            >
                              <Pencil size={14} aria-hidden="true" /> 编辑
                            </button>
                            <button
                              type="button"
                              className="mt-btn"
                              onClick={() => void readRemotePath(openFile.path, openFile.root)}
                              disabled={fileOpenLoading}
                            >
                              <RefreshCw size={14} aria-hidden="true" /> 重新读取
                            </button>
                          </>
                        )}
                      </div>
                      {fileNotice ? (
                        <div className="ssh-workbench__notice is-ok" role="status">
                          <CircleCheck size={14} aria-hidden="true" />
                          <span>{fileNotice}</span>
                        </div>
                      ) : null}
                      {fileError ? (
                        <div className="ssh-workbench__notice is-error" role="alert">
                          <CircleAlert size={14} aria-hidden="true" />
                          <span>{fileError}</span>
                        </div>
                      ) : null}
                      <textarea
                        className={`ssh-file-editor${fileEditing ? ' is-editing' : ''}`}
                        value={openFile.content}
                        onChange={(event) =>
                          setOpenFile((prev) => (prev ? { ...prev, content: event.target.value } : prev))
                        }
                        readOnly={!fileEditing || fileSaving}
                        spellCheck={false}
                        aria-label="远程文件内容预览或编辑"
                      />
                      <div className="ssh-file-editor__hint">
                        {fileEditing
                          ? '保存时携带读取时的 SHA-256 进行冲突校验；远端若已变化会返回冲突且不会覆盖文件。'
                          : '只读预览（UTF-8 文本）。点击「编辑」后可修改；保存会原子替换远端文件。'}
                      </div>
                    </>
                  )}
                </div>
              </div>
            </>
          )}
        </div>
      ) : null}

      {tab === 'git' ? (
        <div className="ssh-workbench__panel ssh-workspace" role="tabpanel" aria-label="Git 工作树">
          <div className="ssh-workspace-toolbar">
            <label className="ssh-root-field">
              <span>项目根目录</span>
              <input
                className="mt-input"
                value={workspaceRoot}
                onChange={(event) => setWorkspaceRoot(event.target.value)}
                placeholder={workspaceRootPlaceholder}
                aria-label="Git 远程项目根目录"
                disabled={!canUseWorkspace || wtBusy !== null || Boolean(selectedProject)}
                title={
                  selectedProject
                    ? '已选择远程项目：Git 根目录固定为该项目的远程路径'
                    : '未选择项目时使用主机默认目录或此处填写的根目录'
                }
                autoComplete="off"
                spellCheck={false}
              />
            </label>
            <button
              type="button"
              className="mt-btn"
              onClick={() => void loadGit(workspaceRoot)}
              disabled={!canUseWorkspace || gitLoading}
            >
              <RefreshCw size={14} className={gitLoading ? 'mt-spin' : undefined} aria-hidden="true" /> 刷新 Git 状态
            </button>
          </div>
          {!canUseWorkspace ? (
            <div className="ssh-workspace-empty">请先选择一台 SSH 主机。</div>
          ) : (
            <div className="ssh-git">
              {gitError ? (
                <div className="ssh-workbench__notice is-error" role="alert">
                  <CircleAlert size={14} aria-hidden="true" />
                  <span>Git 请求失败：{gitError}</span>
                </div>
              ) : null}
              {gitActionError ? (
                <div className="ssh-workbench__notice is-error" role="alert">
                  <CircleAlert size={14} aria-hidden="true" />
                  <span>{gitActionError}</span>
                </div>
              ) : null}
              {gitActionOk ? (
                <div className="ssh-workbench__notice is-ok" role="status">
                  <CircleCheck size={14} aria-hidden="true" />
                  <span>{gitActionOk}</span>
                </div>
              ) : null}
              {copyNotice ? (
                <div className="ssh-workbench__notice is-ok" role="status">
                  <Copy size={14} aria-hidden="true" />
                  <span>{copyNotice}</span>
                </div>
              ) : null}
              {createdWorktree ? (
                <div className="ssh-worktree-created" role="status" aria-label="已创建工作树远程路径">
                  <div className="ssh-worktree-created__body">
                    <strong>已创建工作树，远程路径</strong>
                    <code>{createdWorktree.remotePath}</code>
                  </div>
                  <button
                    type="button"
                    className="mt-btn"
                    onClick={() => void copyRemotePath(createdWorktree.remotePath)}
                  >
                    <Copy size={14} aria-hidden="true" /> 复制远程路径
                  </button>
                  <button
                    type="button"
                    className="mt-btn"
                    onClick={() => openWorktreeInFiles(createdWorktree.rel)}
                  >
                    <Folder size={14} aria-hidden="true" /> 打开工作树目录
                  </button>
                  <button
                    type="button"
                    className="mt-btn mt-primary"
                    onClick={() => openWorktreeInTasks(createdWorktree.remotePath)}
                  >
                    <Play size={14} aria-hidden="true" /> 运行任务
                  </button>
                </div>
              ) : null}
              {gitLoading ? (
                <div className="ssh-workspace-empty">
                  <LoaderCircle size={14} className="mt-spin" aria-hidden="true" /> 正在读取 Git 状态…
                </div>
              ) : null}

              {gitStatus ? (
                <section className={`ssh-git-card${gitStatus.ok ? '' : ' is-error'}`} aria-label="Git 状态">
                  <div className="ssh-git-card__head">
                    <GitBranch size={14} aria-hidden="true" />
                    <strong>
                      {gitStatus.ok
                        ? gitStatus.detached
                          ? 'DETACHED HEAD'
                          : gitStatus.branch ?? '(未知分支)'
                        : 'git status 失败'}
                    </strong>
                    <span className={`ssh-state-pill is-${gitStatus.ok ? (gitStatus.clean ? 'ok' : 'warn') : 'error'}`}>
                      {gitStatus.ok ? (gitStatus.clean ? '工作区干净' : `${gitStatus.changes.length} 项变更`) : '失败'}
                    </span>
                    <span className="mt-grow" />
                    <code className="ssh-git-card__exit">exit {gitStatus.exitCode ?? gitStatus.state}</code>
                  </div>
                  {gitStatus.ok ? (
                    <>
                      <div className="ssh-git-card__meta">
                        {gitStatus.upstream ? <span>上游 {gitStatus.upstream}</span> : <span>无上游跟踪</span>}
                        {gitStatus.ahead > 0 ? <span>ahead {gitStatus.ahead}</span> : null}
                        {gitStatus.behind > 0 ? <span>behind {gitStatus.behind}</span> : null}
                        <span>根 {gitStatus.root}</span>
                      </div>
                      {gitStatus.changes.length > 0 ? (
                        <ul className="ssh-git-changes">
                          {gitStatus.changes.map((change, index) => (
                            <li key={`${change.status}-${change.path}-${index}`}>
                              <code>{change.status}</code>
                              <span>{change.path}</span>
                            </li>
                          ))}
                        </ul>
                      ) : null}
                    </>
                  ) : (
                    <pre className="ssh-git-output">{gitStatus.stderr || gitStatus.stdout || 'git status 没有输出'}</pre>
                  )}
                  {gitStatus.stdout.trim() ? (
                    <details className="ssh-git-raw">
                      <summary>原始 git status 输出</summary>
                      <pre>{gitStatus.stdout}</pre>
                    </details>
                  ) : null}
                </section>
              ) : null}

              {gitBranches ? (
                <section className="ssh-git-card" aria-label="Git 分支">
                  <div className="ssh-git-card__head">
                    <GitBranch size={14} aria-hidden="true" />
                    <strong>分支</strong>
                    <span className="mt-grow" />
                    <code className="ssh-git-card__exit">exit {gitBranches.exitCode ?? gitBranches.state}</code>
                  </div>
                  {gitBranches.ok ? (
                    gitBranches.branches.length > 0 ? (
                      <div className="ssh-branch-list">
                        {gitBranches.branches.map((branch) => (
                          <span
                            key={branch}
                            className={`ssh-branch-chip${branch === gitBranches.current ? ' is-current' : ''}`}
                          >
                            {branch === gitBranches.current ? '● ' : ''}
                            {branch}
                          </span>
                        ))}
                      </div>
                    ) : (
                      <div className="ssh-workspace-empty">仓库暂无分支（可能是空仓库）。</div>
                    )
                  ) : (
                    <pre className="ssh-git-output">{gitBranches.stderr || gitBranches.stdout || 'git branch 失败'}</pre>
                  )}
                </section>
              ) : null}

              <section className="ssh-git-card" aria-label="Git 工作树">
                <div className="ssh-git-card__head">
                  <GitBranch size={14} aria-hidden="true" />
                  <strong>工作树</strong>
                  <span className="mt-grow" />
                  {gitWorktrees ? (
                    <code className="ssh-git-card__exit">exit {gitWorktrees.exitCode ?? gitWorktrees.state}</code>
                  ) : null}
                </div>
                {gitWorktrees && !gitWorktrees.ok ? (
                  <pre className="ssh-git-output">
                    {gitWorktrees.stderr || gitWorktrees.stdout || 'git worktree list 失败'}
                  </pre>
                ) : null}
                {gitWorktrees && gitWorktrees.ok ? (
                  <div className="ssh-worktree-list">
                    {gitWorktrees.items.map((worktree) => {
                      const rel = relativeWorktreePath(gitRootBase, worktree.path)
                      const confirming = rel !== null && confirmRemove === rel
                      return (
                        <div key={worktree.path} className="ssh-worktree-item">
                          <div className="ssh-worktree-item__body">
                            <code className="ssh-worktree-item__path">{worktree.path}</code>
                            <div className="ssh-worktree-item__meta">
                              {worktree.branch ? <span>分支 {worktree.branch}</span> : null}
                              {worktree.detached ? <span>detached</span> : null}
                              {worktree.bare ? <span>bare</span> : null}
                              {worktree.locked ? <span>locked</span> : null}
                              {worktree.prunable ? <span>prunable</span> : null}
                              {worktree.head ? <code>{worktree.head.slice(0, 10)}</code> : null}
                              {!rel ? <span className="ssh-muted">主工作树或不在受控根内的路径不可在此移除</span> : null}
                            </div>
                          </div>
                          <div className="ssh-worktree-item__actions">
                            <button
                              type="button"
                              className="mt-btn"
                              onClick={() => openWorktreeInTasks(worktree.path)}
                              title="在「运行任务」面板中使用该远程工作树路径启动远程 SSH 任务"
                            >
                              <Play size={14} aria-hidden="true" /> 运行
                            </button>
                            <button
                              type="button"
                              className="mt-btn"
                              onClick={() => void copyRemotePath(worktree.path)}
                              title="复制该工作树的完整远程路径"
                            >
                              <Copy size={14} aria-hidden="true" /> 复制路径
                            </button>
                            {rel ? (
                              <button
                                type="button"
                                className="mt-btn"
                                onClick={() => openWorktreeInFiles(rel)}
                                title="在远程文件标签中打开该工作树目录"
                              >
                                <Folder size={14} aria-hidden="true" /> 打开目录
                              </button>
                            ) : null}
                            {rel ? (
                              <button
                                type="button"
                                className={`mt-btn${confirming ? ' mt-btn-danger' : ''}`}
                                disabled={wtBusy !== null}
                                onClick={() => {
                                  if (!confirming) {
                                    setConfirmRemove(rel)
                                    return
                                  }
                                  void removeWorktree(rel)
                                }}
                                onBlur={() => {
                                  if (confirmRemove === rel) setConfirmRemove(null)
                                }}
                                title={
                                  confirming
                                    ? '再次点击确认移除（不强制，脏工作树会被 git 拒绝）'
                                    : '移除工作树（需要二次确认，不使用 --force）'
                                }
                              >
                                {wtBusy === 'remove' && confirming ? (
                                  <LoaderCircle size={14} className="mt-spin" aria-hidden="true" />
                                ) : (
                                  <X size={14} aria-hidden="true" />
                                )}
                                {confirming ? '确认移除' : '移除'}
                              </button>
                            ) : null}
                          </div>
                        </div>
                      )
                    })}
                  </div>
                ) : null}
                {gitWorktrees && gitWorktrees.truncated ? (
                  <div className="ssh-files__truncated">git worktree 输出超过限制，已截断显示。</div>
                ) : null}

                <form className="ssh-worktree-form" onSubmit={(event) => void addWorktree(event)}>
                  <label className="ssh-root-field">
                    <span>工作树相对路径 *</span>
                    <input
                      className="mt-input"
                      value={wtPath}
                      onChange={(event) => setWtPath(event.target.value)}
                      placeholder="worktrees/feature"
                      aria-label="工作树相对路径"
                      disabled={wtBusy !== null}
                      autoComplete="off"
                      spellCheck={false}
                    />
                  </label>
                  <label className="ssh-root-field">
                    <span>模式</span>
                    <select
                      className="mt-select"
                      value={wtMode}
                      onChange={(event) => setWtMode(event.target.value as 'new' | 'existing' | 'detached')}
                      aria-label="工作树模式"
                      disabled={wtBusy !== null}
                    >
                      <option value="new">新建分支并检出</option>
                      <option value="existing">检出已有分支/引用</option>
                      <option value="detached">detached HEAD</option>
                    </select>
                  </label>
                  {wtMode !== 'detached' ? (
                    <label className="ssh-root-field">
                      <span>分支名 *</span>
                      <input
                        className="mt-input"
                        value={wtBranch}
                        onChange={(event) => setWtBranch(event.target.value)}
                        placeholder="feature/demo"
                        aria-label="工作树分支名"
                        disabled={wtBusy !== null}
                        autoComplete="off"
                        spellCheck={false}
                      />
                    </label>
                  ) : null}
                  {wtMode !== 'existing' ? (
                    <label className="ssh-root-field">
                      <span>起始引用（可选）</span>
                      <input
                        className="mt-input"
                        value={wtStart}
                        onChange={(event) => setWtStart(event.target.value)}
                        placeholder={wtMode === 'new' ? '默认 HEAD' : '默认 HEAD'}
                        aria-label="工作树起始引用"
                        disabled={wtBusy !== null}
                        autoComplete="off"
                        spellCheck={false}
                      />
                    </label>
                  ) : null}
                  <button type="submit" className="mt-btn mt-primary" disabled={wtBusy !== null || !canUseWorkspace}>
                    {wtBusy === 'add' ? (
                      <LoaderCircle size={14} className="mt-spin" aria-hidden="true" />
                    ) : (
                      <GitBranch size={14} aria-hidden="true" />
                    )}
                    {wtBusy === 'add' ? '创建中…' : '添加工作树'}
                  </button>
                </form>
                <div className="ssh-git-card__hint">
                  工作树只允许创建/移除在受控根目录内；移除操作不使用 <code>--force</code>，脏工作树或未注册目录会返回真实 git 失败信息。
                </div>
              </section>
            </div>
          )}
        </div>
      ) : null}

      {tab === 'forwards' ? (
        <div className="ssh-workbench__panel ssh-workspace" role="tabpanel" aria-label="端口转发">
          <div className="ssh-workspace-toolbar">
            <span className="ssh-workspace-toolbar__title">
              <Network size={14} aria-hidden="true" /> 端口转发（仅绑定 127.0.0.1）
            </span>
            <span className="mt-grow" />
            <button
              type="button"
              className="mt-btn"
              onClick={() => void loadForwards()}
              disabled={!canUseWorkspace || forwardLoading}
            >
              <RefreshCw size={14} className={forwardLoading ? 'mt-spin' : undefined} aria-hidden="true" /> 刷新转发
            </button>
          </div>
          {!canUseWorkspace ? (
            <div className="ssh-workspace-empty">请先选择一台 SSH 主机。</div>
          ) : (
            <div className="ssh-forwards">
              {forwardError ? (
                <div className="ssh-workbench__notice is-error" role="alert">
                  <CircleAlert size={14} aria-hidden="true" />
                  <span>{forwardError}</span>
                </div>
              ) : null}
              <form className="ssh-forward-form" onSubmit={(event) => void createForward(event)}>
                <label className="ssh-root-field">
                  <span>模式</span>
                  <select
                    className="mt-select"
                    value={fwdMode}
                    onChange={(event) => setFwdMode(event.target.value as SshForwardMode)}
                    aria-label="端口转发模式"
                    disabled={fwdBusy !== null}
                  >
                    <option value="local">本地转发（-L）</option>
                    <option value="remote">远程转发（-R）</option>
                  </select>
                </label>
                <label className="ssh-root-field ssh-root-field--port">
                  <span>本地端口 *</span>
                  <input
                    className="mt-input"
                    value={fwdLocalPort}
                    onChange={(event) => setFwdLocalPort(event.target.value)}
                    inputMode="numeric"
                    aria-label="转发本地端口"
                    disabled={fwdBusy !== null}
                  />
                </label>
                <label className="ssh-root-field ssh-root-field--port">
                  <span>远程端口 *</span>
                  <input
                    className="mt-input"
                    value={fwdRemotePort}
                    onChange={(event) => setFwdRemotePort(event.target.value)}
                    inputMode="numeric"
                    aria-label="转发远程端口"
                    disabled={fwdBusy !== null}
                  />
                </label>
                <button type="submit" className="mt-btn mt-primary" disabled={fwdBusy !== null || !canUseWorkspace}>
                  {fwdBusy === 'create' ? (
                    <LoaderCircle size={14} className="mt-spin" aria-hidden="true" />
                  ) : (
                    <Network size={14} aria-hidden="true" />
                  )}
                  {fwdBusy === 'create' ? '启动中…' : '启动转发'}
                </button>
              </form>
              {forwardLoading ? (
                <div className="ssh-workspace-empty">
                  <LoaderCircle size={14} className="mt-spin" aria-hidden="true" /> 正在读取端口转发…
                </div>
              ) : forwards.length === 0 ? (
                <div className="ssh-workspace-empty">该主机当前没有端口转发记录。</div>
              ) : (
                <div className="ssh-forward-list">
                  {forwards.map((forward) => {
                    const activeForward = forward.state === 'active' || forward.state === 'starting'
                    return (
                      <div key={forward.forwardId} className="ssh-forward-item">
                        <div className="ssh-forward-item__body">
                          <div className="ssh-forward-item__head">
                            <span className={`ssh-state-pill is-${forwardStateTone(forward.state)}`}>
                              {forward.state === 'starting' || forward.state === 'active' ? (
                                <LoaderCircle
                                  size={12}
                                  className={forward.state === 'starting' ? 'mt-spin' : undefined}
                                  aria-hidden="true"
                                />
                              ) : null}
                              {forwardStateLabel(forward.state)}
                            </span>
                            <code>{forward.mode === 'remote' ? '-R' : '-L'}</code>
                            <code>
                              127.0.0.1:{forward.mode === 'remote' ? forward.remotePort : forward.localPort}
                            </code>
                            <span>→</span>
                            <code>
                              {forward.remoteHost}:{forward.mode === 'remote' ? forward.localPort : forward.remotePort}
                            </code>
                          </div>
                          <div className="ssh-forward-item__meta">
                            <code>{forward.forwardId}</code>
                            {forward.pid ? <span>pid {forward.pid}</span> : null}
                            {forward.exitCode !== null && forward.exitCode !== undefined ? (
                              <span>exit {forward.exitCode}</span>
                            ) : null}
                            {forward.reason ? <span>{forward.reason}</span> : null}
                          </div>
                        </div>
                        <button
                          type="button"
                          className="mt-btn mt-btn-danger"
                          onClick={() => void stopForward(forward.forwardId)}
                          disabled={!activeForward || fwdBusy !== null}
                          title={activeForward ? '停止该端口转发子进程' : '转发已停止'}
                        >
                          {fwdBusy === forward.forwardId ? (
                            <LoaderCircle size={14} className="mt-spin" aria-hidden="true" />
                          ) : (
                            <Square size={13} aria-hidden="true" />
                          )}
                          停止
                        </button>
                      </div>
                    )
                  })}
                </div>
              )}
              <div className="ssh-git-card__hint">
                端口转发使用真实 <code>ssh -N -L/-R</code> 子进程（固定 <code>ExitOnForwardFailure=yes</code>），仅绑定
                127.0.0.1；停止转发会终止对应 ssh 子进程。转发状态来自后端真实子进程状态。
              </div>
            </div>
          )}
        </div>
      ) : null}
      {tab === 'tasks' ? (
        <div className="ssh-workbench__panel ssh-workspace" role="tabpanel" aria-label="远程任务">
          <div className="ssh-workspace-toolbar">
            <span className="ssh-workspace-toolbar__title">
              <Play size={14} aria-hidden="true" /> 远程 SSH 任务
            </span>
            <span className="ssh-task-disclaimer" role="note">
              真实启动远端 CLI；与本地 Studio 调度器 / 自动任务尚未合并，不会进入本地任务队列。
            </span>
            <span className="mt-grow" />
            <button
              type="button"
              className="mt-btn"
              onClick={() => selectedHost && void loadGit(effectiveRoot)}
              disabled={!canUseWorkspace || gitLoading}
              title="刷新用于任务路径选择的工作树列表"
            >
              <RefreshCw size={14} className={gitLoading ? 'mt-spin' : undefined} aria-hidden="true" /> 刷新工作树
            </button>
          </div>

          {!selectedHost ? (
            <div className="ssh-workspace-empty">请先选择一台 SSH 主机。</div>
          ) : !selectedProject ? (
            <div className="ssh-workspace-empty">
              请先在上方「远程项目」中选择远程项目；远程 SSH 任务只能在受控远程项目根目录及其 Git
              工作树中运行。
            </div>
          ) : (
            <div className="ssh-tasks">
              <form className="ssh-task-form" onSubmit={(event) => void startTask(event)}>
                <label className="ssh-root-field ssh-task-field--engine">
                  <span>引擎 / 程序（远端需已安装并登录）</span>
                  <select
                    className="mt-select"
                    value={taskEngine}
                    onChange={(event) => setTaskEngine(event.target.value as SshTaskEngine)}
                    aria-label="任务引擎"
                    disabled={taskCreating || taskActive}
                  >
                    {TASK_ENGINE_OPTIONS.map((option) => (
                      <option key={option.value} value={option.value}>
                        {option.label}
                      </option>
                    ))}
                  </select>
                </label>
                <label className="ssh-root-field ssh-task-field--worktree">
                  <span>工作树 / 目录</span>
                  <select
                    className="mt-select"
                    value={taskPathSelectValue}
                    onChange={(event) => {
                      if (event.target.value) selectTaskPath(event.target.value)
                    }}
                    aria-label="选择任务工作树"
                    disabled={taskCreating || taskActive}
                  >
                    <option value={selectedProject.remotePath}>
                      项目根目录 · {selectedProject.remotePath}
                    </option>
                    {(gitWorktrees?.items ?? [])
                      .filter(
                        (item, index, list) =>
                          item.path !== selectedProject.remotePath &&
                          list.findIndex((candidate) => candidate.path === item.path) === index,
                      )
                      .map((item: SshGitWorktree) => (
                        <option key={item.path} value={item.path}>
                          {item.branch ? `${item.branch} · ` : item.detached ? 'detached · ' : ''}
                          {item.path}
                        </option>
                      ))}
                    {taskPathSelectValue === '' ? <option value="">自定义路径（请编辑下方路径）</option> : null}
                  </select>
                </label>
                <label className="ssh-root-field ssh-task-field--path">
                  <span>远程工作树路径（位于项目根 / 受控主机目录内）</span>
                  <input
                    className="mt-input"
                    value={taskRemotePath}
                    onChange={(event) => {
                      setTaskRemotePath(event.target.value)
                      const base = (selectedProject.remotePath || '').trim()
                      const value = event.target.value.trim()
                      if (!value || value === base) setTaskWorktreeId('')
                      else {
                        const rel = relativeWorktreePath(base, value)
                        setTaskWorktreeId(rel ?? value)
                      }
                    }}
                    placeholder={selectedProject.remotePath}
                    aria-label="远程任务工作树路径"
                    disabled={taskCreating || taskActive}
                    autoComplete="off"
                    spellCheck={false}
                  />
                </label>

                {taskEngine === 'git' ? (
                  <label className="ssh-root-field ssh-task-field--prompt">
                    <span>只读 Git 参数（空格分隔，留空默认 status）</span>
                    <input
                      className="mt-input ssh-task-prompt"
                      value={taskArgs}
                      onChange={(event) => setTaskArgs(event.target.value)}
                      placeholder="status --porcelain=v1 --branch --untracked-files=normal"
                      aria-label="只读 Git 参数"
                      disabled={taskCreating || taskActive}
                      autoComplete="off"
                      spellCheck={false}
                    />
                  </label>
                ) : (
                  <label className="ssh-root-field ssh-task-field--prompt">
                    <span>
                      {taskEngine === 'shell'
                        ? 'Shell 命令（经 stdin/base64 传给远端固定脚本）'
                        : '任务描述 / Prompt'}
                    </span>
                    <textarea
                      className="mt-input ssh-task-prompt"
                      value={taskPrompt}
                      onChange={(event) => setTaskPrompt(event.target.value)}
                      rows={3}
                      placeholder={
                        taskEngine === 'shell'
                          ? '例如：git status --short && ls -la'
                          : `输入要交给远端 ${taskEngineLabel(taskEngine)} CLI 的任务描述…`
                      }
                      aria-label="任务描述"
                      disabled={taskCreating || taskActive}
                      spellCheck={false}
                    />
                  </label>
                )}

                <div className="ssh-task-actions">
                  <button
                    type="submit"
                    className="mt-btn mt-primary"
                    disabled={taskCreating || taskActive || !selectedProject || !selectedHost}
                  >
                    {taskCreating ? (
                      <LoaderCircle size={14} className="mt-spin" aria-hidden="true" />
                    ) : (
                      <Play size={14} aria-hidden="true" />
                    )}
                    {taskCreating ? '启动中…' : '启动远程任务'}
                  </button>
                  <button
                    type="button"
                    className="mt-btn"
                    onClick={() => restartTask()}
                    disabled={taskCreating || taskActive || !selectedProject || !selectedHost}
                    title="使用当前路径、引擎与输入重新开始一个新的远程任务"
                  >
                    <RefreshCw
                      size={14}
                      className={taskCreating ? 'mt-spin' : undefined}
                      aria-hidden="true"
                    />{' '}
                    重新开始
                  </button>
                  <button
                    type="button"
                    className="mt-btn mt-btn-danger"
                    onClick={() => void cancelTask()}
                    disabled={!taskId || !taskActive || taskActing !== null}
                    title="终止本地 ssh 子进程并关闭远端进程组（远端脚本 trap 会清理临时文件）"
                  >
                    {taskActing === 'cancel' ? (
                      <LoaderCircle size={14} className="mt-spin" aria-hidden="true" />
                    ) : (
                      <Square size={13} aria-hidden="true" />
                    )}
                    取消
                  </button>
                  <button
                    type="button"
                    className="mt-btn"
                    onClick={() => void closeTask()}
                    disabled={!taskId || !taskActive || taskActing !== null}
                    title="关闭当前远程任务会话"
                  >
                    {taskActing === 'close' ? (
                      <LoaderCircle size={14} className="mt-spin" aria-hidden="true" />
                    ) : (
                      <X size={14} aria-hidden="true" />
                    )}
                    关闭
                  </button>
                </div>
                <div className="ssh-field-hint ssh-task-hint">
                  {taskEngineOption.hint}。固定调用模板 + stdin/base64
                  传递参数；远端缺失 CLI 或执行失败会显示真实退出码与错误，不降级、不伪造输出。需要远端已安装对应
                  CLI 并完成登录。
                </div>
              </form>

              {taskError ? (
                <div className="ssh-workbench__notice is-error" role="alert">
                  <CircleAlert size={14} aria-hidden="true" />
                  <span>远程任务失败：{taskError}</span>
                </div>
              ) : null}

              {task ? (
                <div className="ssh-task-session">
                  <div className="ssh-task-session__head">
                    <span className={`ssh-state-pill is-${taskStateTone(task.state)}`} role="status">
                      {task.state === 'starting' || task.state === 'running' ? (
                        <LoaderCircle
                          size={12}
                          className={task.state === 'starting' ? 'mt-spin' : undefined}
                          aria-hidden="true"
                        />
                      ) : null}
                      {taskStateLabel(task.state)}
                    </span>
                    <code>{task.taskId}</code>
                    <span>引擎 {taskEngineLabel(task.engine)}</span>
                    {task.exitCode !== null && task.exitCode !== undefined ? (
                      <span>exit {task.exitCode}</span>
                    ) : null}
                    {task.timedOut ? <span>超时</span> : null}
                    {task.durationMs !== null && task.durationMs !== undefined ? (
                      <span>{task.durationMs}ms</span>
                    ) : null}
                    {task.truncated ? <span className="ssh-task-truncated">输出已截断为环形缓冲尾部</span> : null}
                  </div>
                  <div className="ssh-task-meta">
                    <span>
                      远程路径 <code>{task.remotePath}</code>
                    </span>
                    {task.worktreeId ? (
                      <span>
                        worktree <code>{task.worktreeId}</code>
                      </span>
                    ) : null}
                    {task.args.length > 0 ? (
                      <span>
                        args <code>{task.args.join(' ')}</code>
                      </span>
                    ) : null}
                    <span>startedBy {task.startedBy}</span>
                    <span>timeout {Math.round(task.timeoutMs / 1000)}s</span>
                    {task.reason ? <span className="ssh-task-reason">{task.reason}</span> : null}
                  </div>
                </div>
              ) : null}

              <pre
                className="ssh-terminal ssh-task-output"
                ref={taskOutputRef}
                aria-live="polite"
                aria-label="远程任务输出"
              >
                {taskOutput.length > 0 ? taskOutput : taskEmptyText}
              </pre>
              <div className="ssh-git-card__hint">
                运行任务使用真实 <code>ssh -T</code> 子进程（固定 <code>StrictHostKeyChecking=yes</code>、
                <code>BatchMode=yes</code>），引擎命令与参数来自固定模板，prompt
                不会拼入 ssh 命令行；取消/关闭/超时会终止本地 ssh
                并触发远端脚本清理，服务或所属项目/主机被删除时也会清理任务。
              </div>
            </div>
          )}
        </div>
      ) : null}
    </section>
  )
}
