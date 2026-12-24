import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type FormEvent,
  type KeyboardEvent,
} from 'react'
import { LoaderCircle, Play, Terminal, X } from 'lucide-react'
import { P2ApiError } from '../../features/studio/p2/p2Api'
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
  NoConversation,
  Notice,
  Pill,
  ProjectSelect,
  toolError,
  toolErrorBrief,
  useConversationProjection,
  useProjectSelection,
  useToolProjects,
  type PillTone,
  type ToolProject,
} from './shared'
import './terminal-workbench.css'

const OUTPUT_LIMIT_CHARS = 300_000
const MAX_INPUT_CHARS = 8192

interface ActionExtras {
  data?: string
  cols?: number
  rows?: number
}

function isWindowsPlatform(): boolean {
  if (typeof navigator === 'undefined') return false
  const probe = `${navigator.platform ?? ''} ${navigator.userAgent ?? ''}`
  return /win/i.test(probe)
}

function shellChoices(isWindows: boolean): string[] {
  return isWindows ? ['powershell', 'cmd', 'pwsh'] : ['bash', 'sh', 'zsh']
}

function appendBounded(current: string, addition: string): string {
  if (!addition) return current
  const next = current + addition
  if (next.length <= OUTPUT_LIMIT_CHARS) return next
  return next.slice(next.length - OUTPUT_LIMIT_CHARS)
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

function exitSummary(meta: TerminalSnapshot): string | null {
  const parts: string[] = []
  if (meta.exitCode !== null) parts.push(`exit=${meta.exitCode}`)
  if (meta.signal) parts.push(`signal=${meta.signal}`)
  if (meta.exitReason) parts.push(`原因=${meta.exitReason}`)
  if (meta.errorMessage) parts.push(meta.errorMessage)
  return parts.length > 0 ? parts.join(' · ') : null
}

export interface TerminalWorkbenchProps {
  conversationId: string | null
  /** Optional member-project override for standalone embedding/tests. */
  projects?: ToolProject[]
}

export default function TerminalWorkbench({ conversationId, projects }: TerminalWorkbenchProps) {
  if (!conversationId) {
    return (
      <NoConversation detail="打开一个会话后即可在成员项目或受控工作树中启动本机终端。" />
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
  return <TerminalWorkbenchView conversationId={conversationId} projects={projects} />
}

function TerminalWorkbenchView({
  conversationId,
  projects,
}: {
  conversationId: string
  projects: ToolProject[]
}) {
  const [selectedProject, setSelectedProject] = useProjectSelection(projects)
  const isWindows = useMemo(() => isWindowsPlatform(), [])
  const shells = useMemo(() => shellChoices(isWindows), [isWindows])
  const [shell, setShell] = useState(() => (isWindows ? 'powershell' : 'bash'))

  const [meta, setMeta] = useState<TerminalSnapshot | null>(null)
  const [output, setOutput] = useState('')
  const [input, setInput] = useState('')
  const [error, setError] = useState<string | null>(null)
  const [notice, setNotice] = useState<string | null>(null)
  const [truncated, setTruncated] = useState(false)
  const [busyStart, setBusyStart] = useState(false)
  const [pending, setPending] = useState(0)
  const [seq, setSeq] = useState(0)
  const [cursor, setCursor] = useState(0)
  const [lost, setLost] = useState(false)

  const tidRef = useRef<string | null>(null)
  const seqRef = useRef(0)
  const cursorRef = useRef(0)
  const queueRef = useRef<Promise<void>>(Promise.resolve())
  const creatingRef = useRef(false)
  const viewportRef = useRef<HTMLDivElement | null>(null)
  const lastResizeRef = useRef('')
  const inputRef = useRef<HTMLInputElement | null>(null)

  const activeSession =
    meta !== null && (meta.state === 'running' || meta.state === 'exiting' || meta.state === 'starting')
  const pollActive =
    meta !== null && (meta.state === 'running' || meta.state === 'exiting') && !lost
  const viewportActive = meta !== null && meta.state === 'running' && !lost
  const canStart = !busyStart && !activeSession && !!selectedProject && projects.length > 0

  const applySnapshot = useCallback((snapshot: TerminalSnapshot, appendOutput: boolean) => {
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
    setMeta(snapshot)
    if (snapshot.stale) {
      setLost(true)
      setError('该终端句柄已失效（服务端无对应活动会话），不会伪造输出；请重新启动终端。')
    }
    if (snapshot.truncated) setTruncated(true)
    if (appendOutput) {
      if (snapshot.output) setOutput((previous) => appendBounded(previous, snapshot.output))
    } else {
      setOutput(snapshot.output ?? '')
    }
  }, [])

  const mergeActionResult = useCallback((result: TerminalActionResult) => {
    seqRef.current = Math.max(seqRef.current, result.seq)
    setSeq(seqRef.current)
    cursorRef.current = Math.max(cursorRef.current, result.nextCursor)
    setCursor(cursorRef.current)
    setMeta((previous) =>
      previous && previous.terminalId === result.terminalId
        ? {
            ...previous,
            state: result.state,
            seq: Math.max(previous.seq, result.seq),
            cursor: result.cursor,
            nextCursor: result.nextCursor,
            cols: result.cols,
            rows: result.rows,
            pty: result.pty,
            capabilities: result.capabilities,
            exitCode: result.exitCode,
            signal: result.signal,
            exitReason: result.exitReason,
            closedAt: result.closedAt,
          }
        : previous,
    )
  }, [])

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

  const measureDims = useCallback((): { cols: number; rows: number } => {
    const element = viewportRef.current
    const width = element?.clientWidth ?? 0
    const height = element?.clientHeight ?? 0
    const cols = width > 0 ? clamp(Math.floor(width / 8), 20, 500) : 100
    const rows = height > 0 ? clamp(Math.floor(height / 18), 5, 200) : 30
    return { cols, rows }
  }, [])

  const startTerminal = useCallback(async () => {
    if (!selectedProject || creatingRef.current) return
    creatingRef.current = true
    setBusyStart(true)
    setError(null)
    setNotice(null)
    setTruncated(false)
    setOutput('')
    setInput('')
    setMeta(null)
    setLost(false)
    setPending(0)

    const previous = tidRef.current
    tidRef.current = null
    seqRef.current = 0
    cursorRef.current = 0
    lastResizeRef.current = ''
    setSeq(0)
    setCursor(0)
    if (previous) {
      await closeStudioTerminal(conversationId, previous).catch(() => undefined)
    }

    const dims = measureDims()
    try {
      const snapshot = await createStudioTerminal(conversationId, {
        scope: { conversationId, projectId: selectedProject },
        shell,
        cols: dims.cols,
        rows: dims.rows,
      })
      tidRef.current = snapshot.terminalId
      lastResizeRef.current = `${snapshot.cols}x${snapshot.rows}`
      applySnapshot(snapshot, false)
      setNotice(
        snapshot.pty
          ? '已创建真实 PTY 终端会话；输出通过游标轮询流式拉取。'
          : '已创建真实管道模式终端会话（无 PTY）；输出通过游标轮询流式拉取，resize 不可用，Ctrl+C 会中断并结束当前会话。',
      )
      window.setTimeout(() => inputRef.current?.focus(), 0)
    } catch (caught) {
      setError(toolError(caught))
      setMeta(null)
    } finally {
      creatingRef.current = false
      setBusyStart(false)
    }
  }, [conversationId, selectedProject, shell, measureDims, applySnapshot])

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
          setLost(true)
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
  }, [conversationId, meta?.terminalId, pollActive, applySnapshot])

  // Keep PTY dimensions in sync where the backend supports PTY resize; in pipe
  // mode the server records cols/rows and explicitly reports resize unsupported.
  useEffect(() => {
    if (!viewportActive) return
    const element = viewportRef.current
    if (!element || typeof ResizeObserver === 'undefined') return
    let timer: number | undefined
    const schedule = () => {
      if (timer !== undefined) window.clearTimeout(timer)
      timer = window.setTimeout(() => {
        const dims = measureDims()
        const key = `${dims.cols}x${dims.rows}`
        if (lastResizeRef.current === key) return
        lastResizeRef.current = key
        void performAction('resize', { cols: dims.cols, rows: dims.rows })
      }, 350)
    }
    const observer = new ResizeObserver(schedule)
    observer.observe(element)
    return () => {
      observer.disconnect()
      if (timer !== undefined) window.clearTimeout(timer)
    }
  }, [viewportActive, measureDims, performAction])

  // Reset view state when switching conversations.
  useEffect(() => {
    tidRef.current = null
    seqRef.current = 0
    cursorRef.current = 0
    queueRef.current = Promise.resolve()
    lastResizeRef.current = ''
    setMeta(null)
    setOutput('')
    setInput('')
    setError(null)
    setNotice(null)
    setTruncated(false)
    setLost(false)
    setSeq(0)
    setCursor(0)
    setPending(0)
    setBusyStart(false)
  }, [conversationId])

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

  const sendLine = useCallback(
    (event?: FormEvent) => {
      event?.preventDefault()
      if (!meta || meta.state !== 'running' || lost) return
      const newline = meta.pty ? '\r' : '\n'
      const data = input + newline
      if (data.length > MAX_INPUT_CHARS) {
        setError('单次输入过长，请控制在 8192 字节以内。')
        return
      }
      setError(null)
      setInput('')
      void performAction('input', { data })
    },
    [meta, input, lost, performAction],
  )

  const interrupt = useCallback(() => {
    if (!meta || meta.state !== 'running' || lost) return
    setError(null)
    void performAction('interrupt')
  }, [meta, lost, performAction])

  const closeTerminal = useCallback(() => {
    if (!meta || meta.state === 'closed' || lost) return
    setError(null)
    void performAction('close')
  }, [meta, lost, performAction])

  const handleInputKeyDown = useCallback(
    (event: KeyboardEvent<HTMLInputElement>) => {
      if (event.ctrlKey && !event.altKey && event.key.toLowerCase() === 'c') {
        event.preventDefault()
        interrupt()
      }
    },
    [interrupt],
  )

  const exitInfo = meta ? exitSummary(meta) : null
  const capabilityNote =
    meta && meta.capabilities
      ? `${meta.capabilities.resize.note} ${meta.capabilities.interrupt.note}`
      : null

  return (
    <div className="mt tw" aria-label="终端工作台">
      <div className="mt-bar tw-bar">
        <ProjectSelect
          projects={projects}
          value={selectedProject}
          onChange={setSelectedProject}
          disabled={activeSession || busyStart}
          label="终端绑定项目"
        />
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
        {!activeSession ? (
          <button
            type="button"
            className="mt-btn mt-primary"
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
        ) : null}
        {meta ? (
          <Pill tone={stateTone(meta.state)}>
            {lost ? '句柄失效' : stateLabel(meta.state)}
          </Pill>
        ) : null}
        {meta ? (
          <span className="tw-meta" title={`终端 ${meta.terminalId}`}>
            {meta.terminalId} · {meta.pty ? 'PTY' : '管道'} · {meta.cols}×{meta.rows}
          </span>
        ) : null}
      </div>

      <div className="tw-body">
        {projects.length === 0 ? (
          <Notice tone="warn">
            当前会话没有可用的成员项目，无法绑定终端工作目录。请先在会话中添加项目成员或受控工作树。
          </Notice>
        ) : null}
        {error ? <Notice tone="error">{error}</Notice> : null}
        {notice ? <Notice tone="info">{notice}</Notice> : null}
        {truncated ? (
          <Notice tone="warn">
            终端输出较多，较早内容已按服务端有界缓冲截断；当前仅保留最近一段真实输出。
          </Notice>
        ) : null}
        {capabilityNote ? (
          <div className="tw-capabilities" role="note">
            {capabilityNote}
          </div>
        ) : null}

        <div className="tw-viewport" ref={viewportRef}>
          {meta ? (
            <pre className="tw-output" role="log" aria-label="终端输出" tabIndex={0}>
              {output}
            </pre>
          ) : (
            <div className="tw-placeholder" role="status">
              <span className="tw-placeholder__icon">
                <Terminal size={22} aria-hidden="true" />
              </span>
              <strong>本机终端</strong>
              <span>
                选择当前会话的成员项目和 Shell 后启动。终端只绑定到所选项目或受控工作树的目录，
                不接受任意路径；输出采用有界缓冲与游标轮询。
              </span>
            </div>
          )}
        </div>

        {meta ? (
          <form className="tw-inputbar" onSubmit={sendLine}>
            <span className="tw-prompt" aria-hidden="true">
              {meta.pty ? '$' : '>'}
            </span>
            <input
              ref={inputRef}
              className="mt-input tw-input"
              aria-label="终端输入"
              value={input}
              onChange={(event) => setInput(event.target.value)}
              onKeyDown={handleInputKeyDown}
              placeholder={
                meta.state === 'running' && !lost
                  ? '输入内容后按 Enter 发送到 shell 标准输入（Ctrl+C 中断）'
                  : '终端已结束，请重新启动'
              }
              disabled={meta.state !== 'running' || lost}
              autoComplete="off"
              autoCapitalize="off"
              spellCheck={false}
            />
            <button
              type="submit"
              className="mt-btn"
              disabled={meta.state !== 'running' || lost}
            >
              发送
            </button>
            <button
              type="button"
              className="mt-btn"
              onClick={interrupt}
              disabled={meta.state !== 'running' || lost}
              title="向运行中的终端发送中断（PTY 为 Ctrl+C，管道模式为进程树信号）"
            >
              中断 (Ctrl+C)
            </button>
            <button
              type="button"
              className="mt-btn mt-btn-danger"
              onClick={closeTerminal}
              disabled={meta.state === 'closed' || lost}
            >
              <X size={14} aria-hidden="true" />
              关闭终端
            </button>
          </form>
        ) : null}

        {meta ? (
          <div className="tw-statusline" aria-live="polite">
            <span>
              <strong>项目</strong> {meta.projectId}
              {meta.worktreeId ? ` · 工作树 ${meta.worktreeId}` : ''}
            </span>
            <span>
              <strong>目录</strong> {meta.cwdRelative ? `./${meta.cwdRelative}` : './'}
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
            {pending > 0 ? (
              <span className="tw-pending">
                <LoaderCircle size={12} className="mt-spin" aria-hidden="true" />
                动作处理中…
              </span>
            ) : null}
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
