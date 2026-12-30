import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
} from 'react'
import { Terminal as XTerminal, type IDisposable, type ITheme } from '@xterm/xterm'
import { FitAddon } from '@xterm/addon-fit'
import '@xterm/xterm/css/xterm.css'
import {
  CircleStop,
  ClipboardPaste,
  Copy,
  Eraser,
  GitBranch,
  Home,
  LoaderCircle,
  Minus,
  Play,
  Plus,
  RotateCcw,
  Square,
  Terminal,
  X,
} from 'lucide-react'
import { P2ApiError } from '../../features/studio/p2/p2Api'
import { useStudio } from '../store'
import {
  closeStudioTerminal,
  createStudioTerminal,
  getStudioTerminal,
  sendStudioTerminalAction,
  type TerminalActionName,
  type TerminalActionResult,
  type TerminalSnapshot,
  type TerminalState,
} from './terminalApi'
import {
  clearOpenTerminalTarget,
  clearOpenTerminalTargetsExcept,
  consumeOpenTerminalTarget,
  listProjectWorktrees,
  peekOpenTerminalTarget,
  type StudioWorktreeItem,
  type StudioWorktreeList,
} from './gitWorktreesApi'
import {
  NoConversation,
  Notice,
  Pill,
  toolError,
  toolErrorBrief,
  useConversationProjection,
  useScopedMembers,
  useToolProjects,
  type PillTone,
  type ToolProject,
} from './shared'
import { studioCodeFont } from '../theme'
import './terminal-workbench.css'

const MAX_INPUT_BYTES = 8192
const MAX_PASTE_CHARS = 65_536
const MIN_FONT_SIZE = 10
const MAX_FONT_SIZE = 18
const DEFAULT_FONT_SIZE = 12

const TERMINAL_THEMES: Record<'dark' | 'light', ITheme> = {
  dark: {
    background: '#0e1012',
    foreground: '#ced3d9',
    cursor: '#c0f868',
    cursorAccent: '#0e1012',
    selectionBackground: '#273124',
    selectionForeground: '#eef0f2',
    black: '#15181b',
    red: '#ff8d8d',
    green: '#69d9a1',
    yellow: '#f2bd72',
    blue: '#73baff',
    magenta: '#bb9aff',
    cyan: '#7fc4c9',
    white: '#ced3d9',
    brightBlack: '#a5aeb9',
    brightRed: '#ffb3b3',
    brightGreen: '#93e6bf',
    brightYellow: '#f7d39b',
    brightBlue: '#a3d2ff',
    brightMagenta: '#d3bdff',
    brightCyan: '#a7dcd8',
    brightWhite: '#eef0f2',
  },
  light: {
    background: '#f7f8fa',
    foreground: '#19212b',
    cursor: '#38710e',
    cursorAccent: '#f7f8fa',
    selectionBackground: '#e5f2da',
    selectionForeground: '#19212b',
    black: '#19212b',
    red: '#b52d3f',
    green: '#11754b',
    yellow: '#9c5006',
    blue: '#166cc0',
    magenta: '#7145ca',
    cyan: '#0f6f73',
    white: '#5d6673',
    brightBlack: '#5d6673',
    brightRed: '#c94356',
    brightGreen: '#188f5c',
    brightYellow: '#b76208',
    brightBlue: '#227fd8',
    brightMagenta: '#8558de',
    brightCyan: '#15858a',
    brightWhite: '#384454',
  },
}

interface ActionExtras {
  data?: string
  cols?: number
  rows?: number
}

function readColorTheme(): 'dark' | 'light' {
  if (typeof document === 'undefined') return 'dark'
  return document.documentElement.dataset.theme === 'light' ? 'light' : 'dark'
}

function currentTerminalTheme(): ITheme {
  return TERMINAL_THEMES[readColorTheme()]
}

function isWindowsPlatform(): boolean {
  if (typeof navigator === 'undefined') return false
  const probe = `${navigator.platform ?? ''} ${navigator.userAgent ?? ''}`
  return /win/i.test(probe)
}

function shellChoices(isWindows: boolean): string[] {
  return isWindows ? ['powershell', 'cmd', 'pwsh'] : ['bash', 'sh', 'zsh']
}

function clamp(value: number, min: number, max: number): number {
  return Math.max(min, Math.min(max, value))
}

function stateTone(state: TerminalState): PillTone {
  if (state === 'running') return 'ok'
  if (state === 'exiting' || state === 'exited') return 'warn'
  return 'neutral'
}

function stateLabel(state: TerminalState): string {
  switch (state) {
    case 'starting':
      return '启动中'
    case 'running':
      return '运行中'
    case 'exiting':
      return '正在结束'
    case 'exited':
      return '已退出'
    case 'closed':
      return '已关闭'
    default:
      return state
  }
}

function actionLabel(action: TerminalActionName): string {
  switch (action) {
    case 'input':
      return '输入'
    case 'resize':
      return '调整尺寸'
    case 'interrupt':
      return '中断'
    case 'close':
      return '关闭'
    default:
      return action
  }
}

function worktreePathBase(pathValue: string): string {
  const parts = pathValue.split(/[\\/]/).filter(Boolean)
  return parts[parts.length - 1] ?? pathValue
}

function worktreeBranchLabel(item: StudioWorktreeItem): string {
  if (item.branch) return item.branch
  if (item.detached) return item.head ? `detached@${item.head.slice(0, 7)}` : 'detached'
  return item.head ? item.head.slice(0, 7) : 'HEAD'
}

function worktreeOptionLabel(item: StudioWorktreeItem): string {
  return `${worktreeBranchLabel(item)} · ${worktreePathBase(item.path)}`
}

function exitSummary(meta: TerminalSnapshot): string | null {
  const parts: string[] = []
  if (meta.exitCode !== null) parts.push(`exit=${meta.exitCode}`)
  if (meta.signal) parts.push(`signal=${meta.signal}`)
  if (meta.exitReason) parts.push(`原因=${meta.exitReason}`)
  if (meta.errorMessage) parts.push(meta.errorMessage)
  return parts.length > 0 ? parts.join(' · ') : null
}

/** Split keyboard/paste text into backend-safe UTF-8 chunks without breaking code points. */
function splitUtf8Chunks(text: string, maxBytes = MAX_INPUT_BYTES): string[] {
  if (!text) return []
  const encoder = new TextEncoder()
  const chunks: string[] = []
  let current = ''
  let bytes = 0
  for (const char of text) {
    const size = encoder.encode(char).length
    if (bytes + size > maxBytes && current) {
      chunks.push(current)
      current = ''
      bytes = 0
    }
    if (size > maxBytes) continue
    current += char
    bytes += size
  }
  if (current) chunks.push(current)
  return chunks
}

export interface TerminalWorkbenchProps {
  conversationId: string | null
  /** Optional member-project override for standalone embedding/tests. */
  projects?: ToolProject[]
}

export default function TerminalWorkbench({ conversationId, projects }: TerminalWorkbenchProps) {
  if (!conversationId) {
    return (
      <NoConversation detail="打开会话后，可以在项目工作树或本机主目录中启动终端。" />
    )
  }
  if (projects) {
    return <TerminalWorkbenchView conversationId={conversationId} projects={projects} />
  }
  return <TerminalWorkbenchConnected conversationId={conversationId} />
}

function TerminalWorkbenchConnected({ conversationId }: { conversationId: string }) {
  const projection = useConversationProjection(conversationId)
  const projects = useToolProjects(projection)
  const visible = useStudio((state) => state.page === 'conversation' && state.benchOpen && state.benchTab === 'terminal')
  return <TerminalWorkbenchView conversationId={conversationId} projects={projects} visible={visible} />
}

function TerminalWorkbenchView({
  conversationId,
  projects,
  visible = true,
}: {
  conversationId: string
  projects: ToolProject[]
  visible?: boolean
}) {
  const [projectChoice, selectProject] = useState<string | null>(null)
  const scopedMembers = useScopedMembers(projects, conversationId)
  const suggestedProject = projects.find((project) => project.id === scopedMembers[0])
  const isWindows = useMemo(() => isWindowsPlatform(), [])
  const shells = useMemo(() => shellChoices(isWindows), [isWindows])
  const [shell, setShell] = useState(() => (isWindows ? 'powershell' : 'bash'))
  const [worktreeList, setWorktreeList] = useState<StudioWorktreeList | null>(null)
  const [worktreeRefresh, setWorktreeRefresh] = useState(0)
  const [worktreesLoading, setWorktreesLoading] = useState(false)
  const [worktreeError, setWorktreeError] = useState<string | null>(null)
  const [selectedWorktree, setSelectedWorktree] = useState('')

  const [meta, setMeta] = useState<TerminalSnapshot | null>(null)
  const [error, setError] = useState<string | null>(null)
  const [notice, setNotice] = useState<string | null>(null)
  const [truncated, setTruncated] = useState(false)
  const [busyStart, setBusyStart] = useState(false)
  const [pending, setPending] = useState(0)
  const [seq, setSeq] = useState(0)
  const [cursor, setCursor] = useState(0)
  const [lost, setLost] = useState(false)
  const [fontSize, setFontSize] = useState(DEFAULT_FONT_SIZE)
  const [hasSelection, setHasSelection] = useState(false)
  const [terminalReady, setTerminalReady] = useState(false)

  const tidRef = useRef<string | null>(null)
  const seqRef = useRef(0)
  const cursorRef = useRef(0)
  const queueRef = useRef<Promise<void>>(Promise.resolve())
  const creatingRef = useRef(false)
  const startButtonRef = useRef<HTMLButtonElement>(null)
  const viewportRef = useRef<HTMLDivElement | null>(null)
  const termHostRef = useRef<HTMLDivElement | null>(null)
  const termRef = useRef<XTerminal | null>(null)
  const fitRef = useRef<FitAddon | null>(null)
  const metaRef = useRef<TerminalSnapshot | null>(null)
  const lostRef = useRef(false)
  const lastResizeRef = useRef('')
  const pendingInputRef = useRef('')
  const flushScheduledRef = useRef(false)
  const fontSizeRef = useRef(fontSize)
  const pendingOutputRef = useRef('')
  const pendingResetRef = useRef(false)

  const activeSession =
    meta !== null && (meta.state === 'running' || meta.state === 'exiting' || meta.state === 'starting')
  const pollActive =
    meta !== null && (meta.state === 'running' || meta.state === 'exiting') && !lost
  const viewportActive = visible && meta !== null && meta.state === 'running' && !lost
  // A running terminal keeps the directory it launched in even if the composer changes scope.
  const following = !activeSession && projectChoice === null && Boolean(suggestedProject)
  const choice = projectChoice === null ? suggestedProject : projects.find((project) => project.id === projectChoice)
  const selectedProject = (activeSession ? meta.projectId : choice?.id) ?? ''
  const checkoutKey = useStudio((state) => {
    const projection = state.projections[conversationId]
    const checkout = projection?.studio?.checkouts?.find((item) => item.projectId === selectedProject)
    return checkout?.locationId ?? checkout?.rootKind ?? projection?.conversation.spaceId
  })
  const worktreesProject = worktreeList?.projectId
  const currentList = worktreesProject === selectedProject ? worktreeList : null
  const conversationTree = currentList?.conversationWorktreeId ?? 'main'
  const expectedLocationId = selectedWorktree ? undefined : currentList?.conversationLocationId
  const projectReady = !selectedProject || (currentList !== null && !worktreeError)
  const canStart = projectReady && !busyStart && !activeSession && !worktreesLoading
  const visibleWorktrees = useMemo(() => currentList?.items ?? [], [currentList])
  const worktreeOptions = useMemo(
    () =>
      visibleWorktrees.filter(
        (item) =>
          !item.isMain &&
          item.managed &&
          item.exists &&
          !item.bare &&
          !item.prunable,
      ),
    [visibleWorktrees],
  )
  const mainWorktree = useMemo(
    () => visibleWorktrees.find((item) => item.isMain) ?? null,
    [visibleWorktrees],
  )
  const selectedTreeId = selectedWorktree || conversationTree
  const selectedWorktreeItem = selectedTreeId === 'main'
    ? null
    : visibleWorktrees.find((item) => item.id === selectedTreeId) ?? null
  const activeWorktreeItem = meta
    ? meta.worktreeId
      ? visibleWorktrees.find((item) => item.id === meta.worktreeId) ?? null
      : mainWorktree
    : null
  const activeBranchLabel = meta
    ? meta.projectId === null
      ? null
      : activeWorktreeItem
        ? worktreeBranchLabel(activeWorktreeItem)
        : meta.worktreeId
          ? meta.worktreeId
          : 'HEAD'
    : selectedWorktreeItem
      ? worktreeBranchLabel(selectedWorktreeItem)
      : mainWorktree
        ? worktreeBranchLabel(mainWorktree)
        : null
  const activeWorktreeLabel = meta
    ? meta.projectId === null
      ? '本机主目录'
      : meta.worktreeId
        ? activeWorktreeItem
          ? `工作树 ${worktreePathBase(activeWorktreeItem.path)}`
          : `工作树 ${meta.worktreeId}`
        : '主工作区'
    : selectedWorktreeItem
      ? `工作树 ${worktreePathBase(selectedWorktreeItem.path)}`
      : selectedProject
        ? '主工作区'
        : '本机主目录'

  const commitMeta = useCallback((next: TerminalSnapshot | null) => {
    metaRef.current = next
    setMeta(next)
  }, [])

  const commitLost = useCallback((next: boolean) => {
    lostRef.current = next
    setLost(next)
  }, [])

  const applySnapshot = useCallback(
    (snapshot: TerminalSnapshot, appendOutput: boolean) => {
      seqRef.current = Math.max(seqRef.current, snapshot.seq)
      setSeq(seqRef.current)
      if (snapshot.reset) {
        cursorRef.current = 0
        setCursor(0)
        setNotice('服务端终端输出游标已重置；已重新同步当前会话状态。')
      } else {
        cursorRef.current = Math.max(cursorRef.current, snapshot.nextCursor)
        setCursor(cursorRef.current)
      }
      const term = termRef.current
      if (term) {
        if (snapshot.reset) {
          term.reset()
          term.write(snapshot.output || '')
        } else if (appendOutput) {
          if (snapshot.output) term.write(snapshot.output)
        } else {
          term.reset()
          if (snapshot.output) term.write(snapshot.output)
        }
      } else if (!appendOutput || snapshot.reset) {
        pendingResetRef.current = true
        pendingOutputRef.current = snapshot.output || ''
      } else if (snapshot.output) {
        pendingOutputRef.current += snapshot.output
      }
      commitMeta(snapshot)
      if (snapshot.stale) {
        commitLost(true)
        setError('该终端句柄已失效（服务端无对应活动会话），不会伪造输出；请重新启动终端。')
      }
      if (snapshot.truncated) setTruncated(true)
    },
    [commitLost, commitMeta],
  )

  const mergeActionResult = useCallback(
    (result: TerminalActionResult) => {
      seqRef.current = Math.max(seqRef.current, result.seq)
      setSeq(seqRef.current)
      cursorRef.current = Math.max(cursorRef.current, result.nextCursor)
      setCursor(cursorRef.current)
      const previous = metaRef.current
      if (previous && previous.terminalId === result.terminalId) {
        commitMeta({
          ...previous,
          state: result.state,
          seq: Math.max(previous.seq, result.seq),
          cursor: result.cursor,
          nextCursor: result.nextCursor,
          cols: result.cols,
          rows: result.rows,
          pty: result.pty,
          backend: result.capabilities.backend,
          capabilities: result.capabilities,
          exitCode: result.exitCode,
          signal: result.signal,
          exitReason: result.exitReason,
          closedAt: result.closedAt,
        })
      }
    },
    [commitMeta],
  )

  const drainSnapshot = useCallback(
    async (tid: string) => {
      try {
        const snapshot = await getStudioTerminal(conversationId, tid, cursorRef.current)
        if (tidRef.current !== tid) return
        applySnapshot(snapshot, true)
      } catch {
        // The next action/poll will surface persistent failures.
      }
    },
    [conversationId, applySnapshot],
  )

  const enqueueAction = useCallback((task: () => Promise<void>): Promise<void> => {
    const run = queueRef.current.then(task, task)
    queueRef.current = run.catch(() => undefined)
    return run
  }, [])

  const performAction = useCallback(
    (action: TerminalActionName, extras: ActionExtras = {}): Promise<void> => {
      const tid = tidRef.current
      if (!tid) return Promise.resolve()
      return enqueueAction(async () => {
        setPending((count) => count + 1)
        try {
          const result = await sendStudioTerminalAction(conversationId, tid, {
            seq: seqRef.current,
            action,
            ...extras,
          })
          if (tidRef.current !== tid) return
          mergeActionResult(result)
          if (result.state !== 'running' && result.state !== 'exiting') {
            // Pull the final bounded output/history after close/interrupt/exit.
            await drainSnapshot(tid)
          }
        } catch (caught) {
          // Always reconcile with GET after an ambiguous or stale action. Never
          // automatically replay input commands.
          let reconciled = false
          try {
            const snapshot = await getStudioTerminal(conversationId, tid, cursorRef.current)
            if (tidRef.current === tid) {
              applySnapshot(snapshot, true)
              reconciled = true
            }
          } catch {
            reconciled = false
          }
          const reconcileNote = reconciled ? ' 已重新读取终端状态。' : ''
          if (caught instanceof P2ApiError && caught.code === 'VERSION_CONFLICT') {
            setError(
              `终端动作序号已过期，本次${actionLabel(action)}未应用；${reconcileNote.trim()} 请确认后重试，不会自动重放输入。`,
            )
          } else if (caught instanceof P2ApiError) {
            setError(`${toolError(caught)}${reconcileNote}`)
          } else {
            setError(
              `${toolErrorBrief(caught)} 动作结果不明，${reconcileNote.trim()} 不会自动重放输入。`,
            )
          }
        } finally {
          setPending((count) => Math.max(0, count - 1))
        }
      })
    },
    [conversationId, enqueueAction, mergeActionResult, drainSnapshot, applySnapshot],
  )

  const interrupt = useCallback(() => {
    const current = metaRef.current
    if (!current || current.state !== 'running' || lostRef.current) return
    setError(null)
    void performAction('interrupt')
    window.setTimeout(() => termRef.current?.focus(), 0)
  }, [performAction])

  const flushPendingInput = useCallback(() => {
    const data = pendingInputRef.current
    pendingInputRef.current = ''
    if (!data) return
    const current = metaRef.current
    if (!current || current.state !== 'running' || lostRef.current) return
    for (const chunk of splitUtf8Chunks(data)) {
      void performAction('input', { data: chunk })
    }
  }, [performAction])

  const queueTerminalInput = useCallback(
    (data: string) => {
      if (!data) return
      const current = metaRef.current
      if (!current || current.state !== 'running' || lostRef.current) return
      pendingInputRef.current += data
      if (flushScheduledRef.current) return
      flushScheduledRef.current = true
      queueMicrotask(() => {
        flushScheduledRef.current = false
        flushPendingInput()
      })
    },
    [flushPendingInput],
  )

  const copySelection = useCallback(async () => {
    const term = termRef.current
    const selection = term?.getSelection() ?? ''
    if (!selection) return
    try {
      if (!navigator.clipboard?.writeText) throw new Error('clipboard unavailable')
      await navigator.clipboard.writeText(selection)
    } catch {
      setError('无法写入剪贴板；请检查浏览器剪贴板权限。')
    }
  }, [])

  const pasteClipboard = useCallback(async () => {
    const current = metaRef.current
    if (!current || current.state !== 'running' || lostRef.current) return
    if (!navigator.clipboard?.readText) {
      setError('当前浏览器不支持读取剪贴板；请使用终端内 Ctrl+V。')
      return
    }
    try {
      let text = await navigator.clipboard.readText()
      if (!text) return
      if (text.length > MAX_PASTE_CHARS) {
        text = text.slice(0, MAX_PASTE_CHARS)
        setNotice(`粘贴内容过长，已截断为 ${MAX_PASTE_CHARS} 字符。`)
      }
      setError(null)
      queueTerminalInput(text)
      window.setTimeout(() => termRef.current?.focus(), 0)
    } catch {
      setError('无法读取剪贴板；请允许浏览器剪贴板权限，或在终端内使用 Ctrl+V。')
    }
  }, [queueTerminalInput])

  const clearScreen = useCallback(() => {
    const term = termRef.current
    if (!term) return
    term.clear()
    term.focus()
  }, [])

  const measureDims = useCallback((): { cols: number; rows: number } => {
    const term = termRef.current
    const fit = fitRef.current
    if (term && fit) {
      try {
        fit.fit()
        if (term.cols > 0 && term.rows > 0) {
          return { cols: clamp(term.cols, 20, 500), rows: clamp(term.rows, 5, 200) }
        }
      } catch {
        // fall through to pixel estimate
      }
    }
    const element = viewportRef.current
    const width = element?.clientWidth ?? 0
    const height = element?.clientHeight ?? 0
    const cols = width > 0 ? clamp(Math.floor(width / 8), 20, 500) : 100
    const rows = height > 0 ? clamp(Math.floor(height / 18), 5, 200) : 30
    return { cols, rows }
  }, [])

  const startTerminal = useCallback(async () => {
    if (creatingRef.current) return
    creatingRef.current = true
    setBusyStart(true)
    setError(null)
    setNotice(null)
    setTruncated(false)
    pendingInputRef.current = ''

    const previous = tidRef.current
    tidRef.current = null
    seqRef.current = 0
    cursorRef.current = 0
    lastResizeRef.current = ''
    setSeq(0)
    setCursor(0)
    commitLost(false)
    commitMeta(null)
    pendingOutputRef.current = ''
    pendingResetRef.current = false
    termRef.current?.reset()
    if (previous) {
      await closeStudioTerminal(conversationId, previous).catch(() => undefined)
    }

    const dims = measureDims()
    try {
      const snapshot = await createStudioTerminal(conversationId, {
        scope: {
          conversationId,
          ...(selectedProject ? { projectId: selectedProject } : {}),
          ...(selectedProject && selectedWorktree && selectedWorktree !== 'main' ? { worktreeId: selectedWorktree } : {}),
        },
        ...(selectedProject && selectedWorktree === 'main' ? { useProjectRoot: true } : {}),
        expectedLocationId,
        shell,
        cols: dims.cols,
        rows: dims.rows,
      })
      tidRef.current = snapshot.terminalId
      lastResizeRef.current = `${snapshot.cols}x${snapshot.rows}`
      applySnapshot(snapshot, false)
      setNotice(
        snapshot.pty
          ? '已连接真实 PTY 会话（ConPTY / POSIX PTY）；直接在终端画布中输入，输出会流式同步。'
          : `已创建真实管道 fallback 终端（无 PTY${snapshot.capabilities.fallbackReason ? `：${snapshot.capabilities.fallbackReason}` : ''}）；resize 不可用，Ctrl+C 会中断并结束当前会话。`,
      )
    } catch (caught) {
      setError(toolError(caught))
      commitMeta(null)
      if (selectedProject) setWorktreeRefresh((value) => value + 1)
    } finally {
      creatingRef.current = false
      setBusyStart(false)
    }
  }, [
    conversationId,
    selectedProject,
    selectedWorktree,
    expectedLocationId,
    shell,
    measureDims,
    applySnapshot,
    commitLost,
    commitMeta,
  ])

  const stopTerminal = useCallback(() => {
    const current = metaRef.current
    if (!current || current.state === 'closed' || lostRef.current) return
    setError(null)
    void performAction('close')
  }, [performAction])

  const closeTerminalView = useCallback(async () => {
    const tid = tidRef.current
    if (!tid) return
    const current = metaRef.current
    setError(null)
    if (current && current.state !== 'closed' && !lostRef.current) {
      await performAction('close')
    }
    if (tidRef.current !== tid) return
    // Always best-effort DELETE so a failed/stale close action never leaks a shell.
    await closeStudioTerminal(conversationId, tid).catch(() => undefined)
    if (tidRef.current !== tid) return
    tidRef.current = null
    seqRef.current = 0
    cursorRef.current = 0
    lastResizeRef.current = ''
    pendingInputRef.current = ''
    setSeq(0)
    setCursor(0)
    commitMeta(null)
    commitLost(false)
    setTruncated(false)
    setNotice(null)
    setError(null)
    pendingOutputRef.current = ''
    pendingResetRef.current = false
    termRef.current?.reset()
    // The toolbar preserves xterm focus while running. Give shortcuts back after close.
    if (termHostRef.current?.contains(document.activeElement)) {
      termRef.current?.blur()
      window.requestAnimationFrame(() => {
        if (document.activeElement === document.body) startButtonRef.current?.focus({ preventScroll: true })
      })
    }
  }, [conversationId, performAction, commitLost, commitMeta])

  const changeFontSize = useCallback((delta: number) => {
    setFontSize((value) => clamp(value + delta, MIN_FONT_SIZE, MAX_FONT_SIZE))
  }, [])

  // Keep latest callbacks reachable from the long-lived xterm instance.
  const interruptRef = useRef(interrupt)
  const queueInputRef = useRef(queueTerminalInput)
  const copyRef = useRef(copySelection)
  const pasteRef = useRef(pasteClipboard)
  interruptRef.current = interrupt
  queueInputRef.current = queueTerminalInput
  copyRef.current = copySelection
  pasteRef.current = pasteClipboard
  fontSizeRef.current = fontSize

  // Mount xterm once; it stays mounted behind the placeholder and is reset for
  // each new session. Opening is deferred until the host has real layout size
  // and the first animation frame, so React StrictMode's mount/cleanup probe
  // never opens and disposes xterm in the same tick (which leaves a queued
  // Viewport scroll sync reading `_renderService.dimensions` after dispose).
  useEffect(() => {
    const host = termHostRef.current
    if (!host) return
    let disposed = false
    let term: XTerminal | null = null
    let fit: FitAddon | null = null
    let dataSub: IDisposable | null = null
    let selectionSub: IDisposable | null = null
    let themeObserver: MutationObserver | null = null
    let sizeObserver: ResizeObserver | null = null
    let openRaf = 0
    let fitRaf = 0

    const hasLayoutSize = () => host.isConnected && host.clientWidth > 0 && host.clientHeight > 0

    const openTerminal = () => {
      openRaf = 0
      if (disposed || term || !hasLayoutSize()) return
      const nextTerm = new XTerminal({
        fontFamily: studioCodeFont(),
        fontSize: fontSizeRef.current,
        lineHeight: 1.45,
        letterSpacing: 0,
        cursorBlink: false,
        cursorStyle: 'block',
        scrollback: 4000,
        convertEol: false,
        allowTransparency: false,
        theme: currentTerminalTheme(),
      })
      const nextFit = new FitAddon()
      nextTerm.loadAddon(nextFit)
      try {
        nextTerm.open(host)
      } catch {
        nextTerm.dispose()
        return
      }
      nextTerm.options.disableStdin = !(
        metaRef.current?.state === 'running' && !lostRef.current
      )
      term = nextTerm
      fit = nextFit
      termRef.current = nextTerm
      fitRef.current = nextFit

      // If a session snapshot arrived before the terminal host was measurable,
      // replay the buffered output once xterm is actually open.
      if (pendingResetRef.current) {
        nextTerm.reset()
        pendingResetRef.current = false
      }
      if (pendingOutputRef.current) {
        nextTerm.write(pendingOutputRef.current)
        pendingOutputRef.current = ''
      }

      dataSub = nextTerm.onData((data) => {
        if (disposed || termRef.current !== nextTerm) return
        const current = metaRef.current
        if (!current || current.state !== 'running' || lostRef.current) return
        if (data === '\x03') {
          interruptRef.current()
          return
        }
        queueInputRef.current(data)
      })
      selectionSub = nextTerm.onSelectionChange(() => {
        if (disposed || termRef.current !== nextTerm) return
        setHasSelection(nextTerm.hasSelection())
      })
      nextTerm.attachCustomKeyEventHandler((event) => {
        if (event.type !== 'keydown') return true
        const key = event.key.toLowerCase()
        if (event.ctrlKey && !event.altKey && !event.shiftKey && key === 'c') {
          event.preventDefault()
          if (nextTerm.hasSelection()) void copyRef.current()
          else interruptRef.current()
          return false
        }
        if (event.ctrlKey && event.shiftKey && !event.altKey && key === 'c') {
          event.preventDefault()
          if (nextTerm.hasSelection()) void copyRef.current()
          return false
        }
        if (event.ctrlKey && event.shiftKey && !event.altKey && key === 'v') {
          event.preventDefault()
          void pasteRef.current()
          return false
        }
        return true
      })

      themeObserver = new MutationObserver(() => {
        if (disposed || termRef.current !== nextTerm) return
        nextTerm.options.theme = currentTerminalTheme()
      })
      themeObserver.observe(document.documentElement, {
        attributes: true,
        attributeFilter: ['data-theme'],
      })

      // The host now has real layout size; stop waiting for visibility.
      sizeObserver?.disconnect()
      sizeObserver = null
      window.removeEventListener('resize', scheduleOpen)
      setTerminalReady(true)

      fitRaf = window.requestAnimationFrame(() => {
        fitRaf = 0
        if (disposed || termRef.current !== nextTerm || !fit) return
        try {
          nextFit.fit()
        } catch {
          // ResizeObserver effect will retry after layout settles.
        }
      })
    }

    const scheduleOpen = () => {
      if (disposed || term) return
      if (openRaf) window.cancelAnimationFrame(openRaf)
      openRaf = window.requestAnimationFrame(openTerminal)
    }

    if (typeof ResizeObserver !== 'undefined') {
      sizeObserver = new ResizeObserver(() => {
        if (!disposed && !term && hasLayoutSize()) scheduleOpen()
      })
      sizeObserver.observe(host)
    }
    window.addEventListener('resize', scheduleOpen)
    // Always defer the first open by one frame: StrictMode's synchronous
    // setup→cleanup→setup cancels this callback before any xterm DOM is built.
    scheduleOpen()

    return () => {
      disposed = true
      if (openRaf) window.cancelAnimationFrame(openRaf)
      if (fitRaf) window.cancelAnimationFrame(fitRaf)
      sizeObserver?.disconnect()
      window.removeEventListener('resize', scheduleOpen)
      themeObserver?.disconnect()
      dataSub?.dispose()
      selectionSub?.dispose()
      const currentTerm = term
      term = null
      if (termRef.current === currentTerm) {
        termRef.current = null
        fitRef.current = null
      }
      if (currentTerm) {
        // Let xterm's own queued Viewport scroll-sync frame run before disposal;
        // disposing synchronously here caused the StrictMode dimensions crash.
        window.requestAnimationFrame(() => {
          try {
            currentTerm.dispose()
          } catch {
            // already disposed
          }
        })
      }
    }
  }, [])

  // Only accept keyboard input while the bound PTY session is live.
  useEffect(() => {
    const term = termRef.current
    if (!terminalReady || !term) return
    term.options.disableStdin = !viewportActive
    if (viewportActive) {
      const timer = window.setTimeout(() => term.focus(), 0)
      return () => window.clearTimeout(timer)
    }
    return undefined
  }, [terminalReady, viewportActive, meta?.terminalId])

  // Fit xterm to the viewport, apply font-size changes and push real cols/rows
  // to the PTY only when the grid size actually changes.
  useEffect(() => {
    const term = termRef.current
    const viewport = viewportRef.current
    if (!visible || !terminalReady || !term || !viewport) return
    term.options.fontSize = fontSize
    let timer: number | undefined
    const fitAndSync = () => {
      const currentTerm = termRef.current
      const fit = fitRef.current
      if (!currentTerm || !fit || currentTerm !== term) return
      try {
        fit.fit()
      } catch {
        return
      }
      if (!viewportActive) return
      const cols = clamp(currentTerm.cols, 1, 500)
      const rows = clamp(currentTerm.rows, 1, 200)
      const key = `${cols}x${rows}`
      if (lastResizeRef.current === key) return
      lastResizeRef.current = key
      void performAction('resize', { cols, rows })
    }
    const schedule = () => {
      if (timer !== undefined) window.clearTimeout(timer)
      timer = window.setTimeout(fitAndSync, 120)
    }
    const observer = new ResizeObserver(schedule)
    observer.observe(viewport)
    const raf = window.requestAnimationFrame(fitAndSync)
    return () => {
      observer.disconnect()
      if (timer !== undefined) window.clearTimeout(timer)
      window.cancelAnimationFrame(raf)
    }
  }, [visible, terminalReady, viewportActive, performAction, fontSize])

  // Poll output with a cursor while the session is live.
  useEffect(() => {
    const tid = meta?.terminalId
    if (!tid || !pollActive) return
    let cancelled = false
    let timer: number | undefined
    const schedule = (delayMs: number) => {
      if (cancelled) return
      timer = window.setTimeout(() => {
        void tick()
      }, delayMs)
    }
    const tick = async () => {
      try {
        const snapshot = await getStudioTerminal(conversationId, tid, cursorRef.current)
        if (cancelled || tidRef.current !== tid) return
        applySnapshot(snapshot, true)
        if (snapshot.state === 'running' || snapshot.state === 'exiting') schedule(180)
      } catch (caught) {
        if (cancelled) return
        if (caught instanceof P2ApiError && caught.status === 404) {
          commitLost(true)
          setError('终端会话已失效或不存在；不会伪造输出，请重新启动终端。')
          return
        }
        setError(toolError(caught))
        schedule(1000)
      }
    }
    schedule(60)
    return () => {
      cancelled = true
      if (timer !== undefined) window.clearTimeout(timer)
    }
  }, [conversationId, meta?.terminalId, pollActive, applySnapshot, commitLost])

  // Reset view state when switching conversations.
  useEffect(() => {
    clearOpenTerminalTargetsExcept(conversationId)
    tidRef.current = null
    seqRef.current = 0
    cursorRef.current = 0
    queueRef.current = Promise.resolve()
    lastResizeRef.current = ''
    pendingInputRef.current = ''
    pendingOutputRef.current = ''
    pendingResetRef.current = false
    metaRef.current = null
    lostRef.current = false
    setMeta(null)
    setError(null)
    setNotice(null)
    setTruncated(false)
    setLost(false)
    setSeq(0)
    setCursor(0)
    setPending(0)
    setBusyStart(false)
    setHasSelection(false)
    selectProject(null)
    setSelectedWorktree('')
    termRef.current?.reset()
  }, [conversationId])

  // Apply a worktree handoff from GitWorkbench ("打开终端"). The pending target
  // is read repeatably: StrictMode's mount effect replay (setup -> cleanup ->
  // setup) re-applies it after the conversation reset effect rather than losing
  // the one-shot selection. It is only consumed once the committed selection
  // has been validated against the loaded worktree list below.
  useEffect(() => {
    if (!visible) return
    const target = peekOpenTerminalTarget(conversationId)
    if (!target) return
    if (activeSession || busyStart) {
      if (metaRef.current?.projectId !== target.projectId || (metaRef.current?.worktreeId ?? 'main') !== target.worktreeId) {
        setNotice('当前终端正在运行。停止后可切换到所选工作树。')
      }
      return
    }
    if (!projects.some((project) => project.id === target.projectId)) return
    selectProject(target.projectId)
    setSelectedWorktree(target.worktreeId)
  }, [visible, conversationId, projects, activeSession, busyStart])

  // An empty worktree selection follows the conversation checkout until launch.
  useEffect(() => {
    if (!visible) return
    if (!selectedProject) {
      setWorktreeList(null)
      setWorktreeError(null)
      setWorktreesLoading(false)
      return
    }
    let cancelled = false
    setWorktreesLoading(true)
    setWorktreeError(null)
    void listProjectWorktrees(selectedProject, conversationId)
      .then((list) => {
        if (cancelled) return
        setWorktreeList(list)
        setSelectedWorktree((current) =>
          current === 'main' || current &&
          list.items.some(
            (item) =>
              item.id === current &&
              !item.isMain &&
              item.managed &&
              item.exists &&
              !item.bare &&
              !item.prunable,
          )
            ? current
            : '',
        )
      })
      .catch((caught) => {
        if (cancelled) return
        setWorktreeList(null)
        setWorktreeError(toolError(caught))
        setSelectedWorktree('')
      })
      .finally(() => {
        if (!cancelled) setWorktreesLoading(false)
      })
    return () => {
      cancelled = true
    }
  }, [conversationId, selectedProject, checkoutKey, visible, worktreeRefresh])

  // Confirm the handoff only after the target project is selected and its real
  // worktree list has settled. If the requested worktree vanished, the loader
  // falls back to the conversation checkout and the handoff is still consumed so it
  // cannot linger or override a later manual selection.
  useEffect(() => {
    if (!visible) return
    const target = peekOpenTerminalTarget(conversationId)
    if (!target) return
    if (selectedProject !== target.projectId) return
    if (worktreesLoading || worktreesProject !== selectedProject) return
    const targetAvailable =
      !target.worktreeId || target.worktreeId === 'main' || worktreeOptions.some((item) => item.id === target.worktreeId)
    const expectedWorktree = targetAvailable ? target.worktreeId : ''
    if (selectedWorktree !== expectedWorktree) return
    consumeOpenTerminalTarget(conversationId, target.handoffId)
  }, [
    visible,
    conversationId,
    selectedProject,
    selectedWorktree,
    worktreesLoading,
    worktreesProject,
    worktreeOptions,
  ])

  // Best-effort DELETE on unmount so closing the panel does not leave a shell.
  useEffect(() => {
    return () => {
      const tid = tidRef.current
      if (tid) {
        tidRef.current = null
        void closeStudioTerminal(conversationId, tid).catch(() => undefined)
      }
    }
  }, [conversationId])

  const exitInfo = meta ? exitSummary(meta) : null
  const capabilityNote =
    meta && meta.capabilities
      ? `${meta.capabilities.resize.note} ${meta.capabilities.interrupt.note}`
      : null
  const running = meta?.state === 'running' && !lost

  return (
    <div className="mt tw" aria-label="终端工作台">
      <div className="mt-bar tw-bar">
        <label
          className="mt-pick tw-project-pick"
          title="选择本轮项目、固定项目或本机主目录"
        >
          {selectedProject ? (
            <GitBranch size={14} aria-hidden="true" />
          ) : (
            <Home size={14} aria-hidden="true" />
          )}
          <span className="mt-sr-only">终端绑定项目</span>
          <select
            className="mt-select"
            aria-label="终端绑定项目"
            value={following ? 'follow' : selectedProject}
            onChange={(event) => {
              clearOpenTerminalTarget(conversationId)
              selectProject(event.target.value === 'follow' ? null : event.target.value)
              setSelectedWorktree('')
            }}
            disabled={activeSession || busyStart}
          >
            <option value="">本机主目录（不绑定项目）</option>
            {suggestedProject ? <option value="follow">跟随本轮 · {suggestedProject.code}</option> : null}
            {projects.map((project) => (
              <option key={project.id} value={project.id}>
                {project.code}
                {project.name ? ` · ${project.name}` : ''}
              </option>
            ))}
          </select>
        </label>
        <label
          className="mt-pick tw-worktree-pick"
          title={
            selectedProject
              ? '终端绑定工作树（主工作区或受控 linked worktree）'
              : '选择成员项目后可绑定受控工作树'
          }
        >
          <GitBranch size={14} aria-hidden="true" />
          <span className="mt-sr-only">终端工作树</span>
          <select
            className="mt-select"
            aria-label="终端工作树"
            value={selectedProject ? selectedWorktree : ''}
            onChange={(event) => {
              clearOpenTerminalTarget(conversationId)
              if (event.target.value) selectProject(selectedProject)
              setSelectedWorktree(event.target.value)
            }}
            disabled={activeSession || busyStart || worktreesLoading || !selectedProject}
            title={
              selectedProject
                ? worktreeError ?? '选择主工作区或受控 linked worktree'
                : '选择成员项目后可绑定受控工作树'
            }
          >
            <option value="">
              {!selectedProject ? '主工作区（未绑定项目）' : conversationTree === 'main'
                ? `主工作区${mainWorktree?.branch ? ' · ' + mainWorktree.branch : ''}`
                : '跟随会话 · ' + (visibleWorktrees.find((item) => item.id === conversationTree)?.branch || '当前工作树')}
            </option>
            {conversationTree !== 'main' || selectedWorktree === 'main' ? (
              <option value="main">主工作区 · {mainWorktree?.branch || 'HEAD'}</option>
            ) : null}
            {worktreeOptions.map((item) => (
              <option key={item.id} value={item.id}>
                {worktreeOptionLabel(item)}
              </option>
            ))}
          </select>
        </label>
        <label className="mt-pick" title="本机 Shell">
          <Terminal size={14} aria-hidden="true" />
          <span className="mt-sr-only">Shell</span>
          <select
            className="mt-select"
            aria-label="终端 Shell"
            value={shell}
            onChange={(event) => setShell(event.target.value)}
            disabled={activeSession || busyStart}
          >
            {shells.map((entry) => (
              <option key={entry} value={entry}>
                {entry}
              </option>
            ))}
          </select>
        </label>
        {activeSession ? (
          <>
            <button
              type="button"
              className="mt-btn tw-lifecycle"
              onClick={() => void startTerminal()}
              disabled={busyStart}
              title="关闭当前会话并重新启动终端"
            >
              {busyStart ? (
                <LoaderCircle size={14} className="mt-spin" aria-hidden="true" />
              ) : (
                <RotateCcw size={14} aria-hidden="true" />
              )}
              {busyStart ? '正在启动…' : '重启'}
            </button>
            <button
              type="button"
              className="mt-btn tw-lifecycle"
              onClick={stopTerminal}
              disabled={!running}
              title="停止终端进程（保留当前输出）"
            >
              <Square size={13} aria-hidden="true" />
              停止
            </button>
          </>
        ) : (
          <button
            type="button"
            ref={startButtonRef}
            className="mt-btn mt-primary tw-lifecycle"
            onClick={() => void startTerminal()}
            disabled={!canStart}
          >
            {busyStart ? (
              <LoaderCircle size={14} className="mt-spin" aria-hidden="true" />
            ) : (
              <Play size={14} aria-hidden="true" />
            )}
            {busyStart ? '正在启动…' : meta ? '重新启动' : '启动终端'}
          </button>
        )}
        {meta ? (
          <Pill tone={lost ? 'warn' : stateTone(meta.state)}>
            {lost ? '句柄失效' : stateLabel(meta.state)}
          </Pill>
        ) : null}
        {selectedProject ? (
          <span
            className="tw-meta tw-context"
            title={`${activeBranchLabel ?? 'HEAD'} · ${activeWorktreeLabel}`}
          >
            <GitBranch size={12} aria-hidden="true" />
            <span className="tw-context__branch">{activeBranchLabel ?? 'HEAD'}</span>
            <span aria-hidden="true">·</span>
            <span className="tw-context__worktree">{activeWorktreeLabel}</span>
          </span>
        ) : (
          <span
            className="tw-meta tw-context"
            title="终端在本机主目录启动，不绑定会话项目"
          >
            <Home size={12} aria-hidden="true" />
            <span className="tw-context__worktree">本机主目录</span>
            <span aria-hidden="true">·</span>
            <span>不绑定项目</span>
          </span>
        )}
        {meta ? (
          <span className="tw-meta" title={`终端 ${meta.terminalId}`}>
            {meta.terminalId} · {meta.pty ? 'PTY' : '管道 fallback'} · {meta.cols}×{meta.rows}
          </span>
        ) : null}
      </div>

      <div className="tw-body">
        {error ? <Notice tone="error">{error}</Notice> : null}
        {worktreeError ? (
          <Notice tone="warn" action={
            <button type="button" className="mt-btn" onClick={() => setWorktreeRefresh((value) => value + 1)}>重试</button>
          }>无法核实会话工作树：{worktreeError}</Notice>
        ) : null}
        {notice ? <Notice tone="info">{notice}</Notice> : null}
        {truncated ? (
          <Notice tone="warn">
            终端输出较多，较早内容已按服务端有界缓冲截断；当前仅保留最近一段真实输出。
          </Notice>
        ) : null}

        <div
          className="tw-toolbar"
          role="toolbar"
          aria-label="终端工具栏"
          onMouseDown={(event) => {
            if ((event.target as HTMLElement).closest('button')) event.preventDefault()
          }}
        >
          <div className="tw-toolbar__group">
            <button
              type="button"
              className="mt-btn tw-tool"
              onClick={interrupt}
              disabled={!running}
              title="发送 Ctrl+C 中断当前命令"
              aria-label="中断当前命令 (Ctrl+C)"
            >
              <CircleStop size={13} aria-hidden="true" />
              <span className="tw-tool-label">中断</span>
            </button>
            <button
              type="button"
              className="mt-btn tw-tool"
              onClick={() => void copySelection()}
              disabled={!hasSelection}
              title="复制选中的终端文本"
              aria-label="复制选中文本"
            >
              <Copy size={13} aria-hidden="true" />
              <span className="tw-tool-label">复制</span>
            </button>
            <button
              type="button"
              className="mt-btn tw-tool"
              onClick={() => void pasteClipboard()}
              disabled={!running}
              title="粘贴剪贴板内容（包含换行时可能直接执行命令）"
              aria-label="粘贴剪贴板内容"
            >
              <ClipboardPaste size={13} aria-hidden="true" />
              <span className="tw-tool-label">粘贴</span>
            </button>
            <button
              type="button"
              className="mt-btn tw-tool"
              onClick={clearScreen}
              disabled={!meta}
              title="清屏（仅清除本地显示，不结束 shell）"
              aria-label="清屏"
            >
              <Eraser size={13} aria-hidden="true" />
              <span className="tw-tool-label">清屏</span>
            </button>
          </div>
          <div className="tw-toolbar__group tw-toolbar__group--end">
            <button
              type="button"
              className="mt-btn tw-tool tw-tool--icon"
              onClick={() => changeFontSize(-1)}
              disabled={fontSize <= MIN_FONT_SIZE}
              title="缩小终端字号"
              aria-label="缩小终端字号"
            >
              <Minus size={13} aria-hidden="true" />
            </button>
            <span className="tw-fontsize" aria-live="polite" aria-label={`终端字号 ${fontSize} 像素`}>
              {fontSize}px
            </span>
            <button
              type="button"
              className="mt-btn tw-tool tw-tool--icon"
              onClick={() => changeFontSize(1)}
              disabled={fontSize >= MAX_FONT_SIZE}
              title="放大终端字号"
              aria-label="放大终端字号"
            >
              <Plus size={13} aria-hidden="true" />
            </button>
            <button
              type="button"
              className="mt-btn mt-btn-danger tw-tool"
              onClick={() => void closeTerminalView()}
              disabled={!meta}
              title="关闭终端并清空终端画布"
              aria-label="关闭终端"
            >
              <X size={13} aria-hidden="true" />
              <span className="tw-tool-label">关闭</span>
            </button>
          </div>
        </div>

        <div className="tw-viewport" ref={viewportRef}>
          <div className="tw-xterm-host" ref={termHostRef} inert={!meta} />
          {pending > 0 ? (
            <span className="tw-pending" role="status">
              <LoaderCircle size={12} className="mt-spin" aria-hidden="true" />
              动作处理中…
            </span>
          ) : null}
          {!meta ? (
            <div className="tw-placeholder" role="status">
              <span className="tw-placeholder__icon">
                <Terminal size={22} aria-hidden="true" />
              </span>
              <strong>本机终端</strong>
              <span>
                {selectedProject
                  ? selectedWorktreeItem?.path ?? mainWorktree?.path ?? '正在核对工作目录…'
                  : '将在本机主目录中启动。'}
              </span>
            </div>
          ) : null}
        </div>

        {meta ? (
          <div className="tw-statusline" aria-live="polite">
            <span>
              <strong>项目</strong>{' '}
              {meta.projectId ? meta.projectId : '本机（不绑定项目）'}
            </span>
            <span>
              <strong>分支</strong> {activeBranchLabel ?? '—'}
            </span>
            <span>
              <strong>工作树</strong> {activeWorktreeLabel}
            </span>
            <span>
              <strong>目录</strong>{' '}
              {meta.projectId
                ? meta.cwdRelative
                  ? `./${meta.cwdRelative}`
                  : './'
                : meta.cwd || '~'}
            </span>
            <span>
              <strong>动作序号</strong> {seq}
            </span>
            <span>
              <strong>输出游标</strong> {cursor}
            </span>
            <span>
              <strong>缓冲</strong> {meta.bufferBytes} B
            </span>
          </div>
        ) : null}
        {capabilityNote ? (
          <div className="tw-capabilities" role="note">
            {capabilityNote}
          </div>
        ) : null}
        {exitInfo && meta && meta.state !== 'running' ? (
          <div className="tw-exitline" role="status">
            进程状态：{stateLabel(meta.state)} · {exitInfo}
          </div>
        ) : null}
      </div>
    </div>
  )
}
