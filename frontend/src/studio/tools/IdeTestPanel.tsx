import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import {
  Bug,
  ChevronDown,
  CornerDownRight,
  CornerUpRight,
  Crosshair,
  FlaskConical,
  ListChecks,
  LoaderCircle,
  Pause,
  Play,
  PlugZap,
  Plus,
  RefreshCw,
  Send,
  Square,
  StepForward,
  Terminal,
  Trash2,
  Wrench,
  X,
} from 'lucide-react'
import {
  cancelIdeRun,
  getIdeConfig,
  getIdeDebugSnapshot,
  getIdeRun,
  listIdeRuns,
  runIdeDebugAction,
  startIdeRun,
  updateIdeConfig,
  type IdeDebugActionInput,
  type IdeDebugOutputEntry,
  type IdeDebugSnapshot,
  type IdeProjectConfig,
  type IdeRunKind,
  type IdeRunSnapshot,
  type IdeRunStatus,
} from './ideRunApi'
import { listProjectWorktrees, type StudioWorktreeItem } from './gitWorktreesApi'
import { ConfirmDialog } from '../components/ui'
import { Notice, Pill, toolError, useToolToast, type PillTone } from './shared'
import './ide-test.css'

const MAX_RENDER_OUTPUT = 120_000
const POLL_INTERVAL_MS = 450
const DEBUG_POLL_INTERVAL_MS = 900

function debugOutputLabel(entry: IdeDebugOutputEntry): string {
  if (entry.kind === 'evaluation') return entry.level === 'error' ? '求值错误' : '求值'
  if (entry.kind === 'console') return `控制台·${entry.level}`
  if (entry.kind === 'exception') return '异常'
  return '调试器'
}

export interface IdeTestPanelProps {
  conversationId: string
  projectId: string
  projectCode?: string
  readOnly?: boolean
  onChanged?: () => void
}

function isActiveStatus(status: IdeRunStatus): boolean {
  return status === 'queued' || status === 'running'
}

function statusLabel(status: IdeRunStatus, kind: IdeRunKind): string {
  switch (status) {
    case 'queued':
      return '排队中'
    case 'running':
      return kind === 'debug' ? '调试中' : '运行中'
    case 'passed':
      return kind === 'debug' ? '已正常退出' : '通过'
    case 'failed':
      return '失败'
    case 'canceled':
      return '已取消'
    case 'timed_out':
      return '已超时'
  }
}

function statusTone(status: IdeRunStatus): PillTone {
  if (status === 'passed') return 'ok'
  if (status === 'failed' || status === 'timed_out') return 'danger'
  if (status === 'running' || status === 'queued') return 'accent'
  return 'neutral'
}

function formatDuration(ms: number | null): string {
  if (ms === null || !Number.isFinite(ms)) return '—'
  if (ms < 1000) return `${Math.max(0, Math.round(ms))} ms`
  if (ms < 60_000) return `${(ms / 1000).toFixed(1)} s`
  const minutes = Math.floor(ms / 60_000)
  const seconds = Math.round((ms % 60_000) / 1000)
  return `${minutes} 分 ${seconds} 秒`
}

function formatTime(iso: string): string {
  const date = new Date(iso)
  if (Number.isNaN(date.getTime())) return iso
  return date.toLocaleString('zh-CN', {
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
    hour12: false,
  })
}

function describeError(message: string, timeoutMs?: number): string {
  if (message === 'server_restarted') return '服务已重启，这次运行被中断。'
  if (message === 'server_shutdown') return '服务关闭，这次运行已终止。'
  const timeout = /^timeout_after_(\d+)ms$/.exec(message)
  if (timeout) {
    const limit = timeoutMs ?? Number(timeout[1])
    return `运行超过 ${formatDuration(limit)} 超时上限，已终止进程树。`
  }
  return message
}

function quoteDisplayArgument(value: string): string {
  if (value === '') return '""'
  if (/^[A-Za-z0-9_./:=@%+-]+$/.test(value)) return value
  return `"${value.replace(/\\/g, '\\\\').replace(/"/g, '\\"')}"`
}

function displayCommand(command: string, args: string[]): string {
  return [command, ...args].map(quoteDisplayArgument).join(' ')
}

function worktreeLabel(item: StudioWorktreeItem): string {
  const branch = item.branch ?? (item.detached ? 'detached' : item.id)
  const base = item.path.replace(/[\\/]+$/, '').split(/[\\/]/).pop() ?? item.id
  return `工作树 ${branch} · ${base}`
}

interface CommandDraft {
  name: string
  command: string
  args: string
}

export default function IdeTestPanel(props: IdeTestPanelProps) {
  const [drafts, setDrafts] = useState<Record<string, CommandDraft>>({})
  const scope = `${props.conversationId}\u0000${props.projectId}`
  const draft = drafts[scope] ?? { name: '', command: 'node', args: '' }
  return (
    <ProjectTests
      key={scope}
      {...props}
      draft={draft}
      updateDraft={(next) => setDrafts((previous) => ({ ...previous, [scope]: next }))}
    />
  )
}

function ProjectTests({
  conversationId,
  projectId,
  projectCode,
  readOnly = false,
  onChanged,
  draft,
  updateDraft,
}: IdeTestPanelProps & { draft: CommandDraft; updateDraft: (draft: CommandDraft) => void }) {
  const toast = useToolToast()
  const onChangedRef = useRef(onChanged)
  onChangedRef.current = onChanged

  const [worktrees, setWorktrees] = useState<StudioWorktreeItem[]>([])
  const [worktreeId, setWorktreeId] = useState('')
  const [config, setConfig] = useState<IdeProjectConfig | null>(null)
  const [configLoading, setConfigLoading] = useState(false)
  const [configError, setConfigError] = useState<string | null>(null)
  const [configSeq, setConfigSeq] = useState(0)
  const [testId, setTestId] = useState('')
  const [debugId, setDebugId] = useState('')

  const [runs, setRuns] = useState<IdeRunSnapshot[]>([])
  const [runsLoading, setRunsLoading] = useState(false)
  const [runsError, setRunsError] = useState<string | null>(null)

  const [run, setRun] = useState<IdeRunSnapshot | null>(null)
  const [output, setOutput] = useState('')
  const offsetRef = useRef(0)
  const consoleRef = useRef<HTMLPreElement | null>(null)

  const [action, setAction] = useState<'test' | 'debug' | 'cancel' | null>(null)
  const [configBusy, setConfigBusy] = useState(false)
  const [actionError, setActionError] = useState<string | null>(null)

  const { name: customName, command: customCommand, args: customArgs } = draft
  const [removeId, setRemoveId] = useState<string | null>(null)
  const commandToRemove = config?.customCommands.find((command) => command.id === removeId)

  // Embedded Node Inspector / CDP debugger state (only for debug runs).
  const [debug, setDebug] = useState<IdeDebugSnapshot | null>(null)
  const [debugError, setDebugError] = useState<string | null>(null)
  const [debugLoadError, setDebugLoadError] = useState<string | null>(null)
  const [debugBusy, setDebugBusy] = useState<string | null>(null)
  const [debugRefresh, setDebugRefresh] = useState(0)
  const debugReqSeqRef = useRef(0)
  const bpPrefillDoneRef = useRef(false)
  const [bpFile, setBpFile] = useState('')
  const [bpLine, setBpLine] = useState('')
  const [evalExpr, setEvalExpr] = useState('')

  const hasProject = projectId.trim().length > 0
  const activeRun = run !== null && isActiveStatus(run.status)
  const busy = action !== null || activeRun
  const controlsBusy = busy || configBusy || configLoading

  const debugRunId = run?.kind === 'debug' ? run.id : null
  const debugRunActive = run?.kind === 'debug' && isActiveStatus(run.status)
  const debugInspectorReady = run?.kind === 'debug' && run.inspector !== null
  const showDebugger = debugRunId !== null && debugInspectorReady
  const debugControlsDisabled = debugBusy !== null || readOnly || !debugRunActive || !debug?.connected

  // Linked worktrees of this project/conversation; failure just hides the selector.
  useEffect(() => {
    let cancelled = false
    setWorktreeId('')
    if (!hasProject) {
      setWorktrees([])
      return
    }
    listProjectWorktrees(projectId, conversationId)
      .then((list) => {
        if (cancelled) return
        setWorktrees(
          list.items.filter(
            (item) => !item.isMain && item.exists && !item.bare && !item.prunable,
          ),
        )
      })
      .catch(() => {
        if (!cancelled) setWorktrees([])
      })
    return () => {
      cancelled = true
    }
  }, [hasProject, projectId, conversationId])

  // Detected commands for the selected root (project root or controlled worktree).
  useEffect(() => {
    let cancelled = false
    setConfigError(null)
    if (!hasProject) {
      setConfig(null)
      setConfigLoading(false)
      return
    }
    setConfigLoading(true)
    getIdeConfig(projectId, {
      conversationId,
      ...(worktreeId ? { worktreeId } : {}),
    })
      .then((next) => {
        if (cancelled) return
        if (next.projectId !== projectId || (next.root.worktreeId ?? '') !== worktreeId) {
          throw new Error('返回的配置与当前项目或工作树不匹配，请重新检测。')
        }
        setConfig(next)
        setTestId((prev) =>
          next.testCandidates.some((item) => item.id === prev) ? prev : next.testCandidates[0]?.id ?? '',
        )
        setDebugId((prev) =>
          next.debugCandidates.some((item) => item.id === prev) ? prev : next.debugCandidates[0]?.id ?? '',
        )
      })
      .catch((error) => {
        if (cancelled) return
        setConfig(null)
        setConfigError(toolError(error))
      })
      .finally(() => {
        if (!cancelled) setConfigLoading(false)
      })
    return () => {
      cancelled = true
    }
  }, [hasProject, projectId, conversationId, worktreeId, configSeq])

  const refreshRuns = useCallback(async (): Promise<void> => {
    if (!hasProject) {
      setRuns([])
      setRunsError(null)
      setRunsLoading(false)
      return
    }
    setRunsLoading(true)
    setRunsError(null)
    try {
      const res = await listIdeRuns(projectId, { conversationId, limit: 12 })
      setRuns(res.items)
    } catch (error) {
      setRunsError(toolError(error))
    } finally {
      setRunsLoading(false)
    }
  }, [hasProject, projectId, conversationId])

  useEffect(() => {
    void refreshRuns()
  }, [refreshRuns])

  // Poll the selected run while it is active, appending output deltas.
  const runIdValue = run?.id ?? null
  const runStatusValue = run?.status ?? null
  useEffect(() => {
    if (!hasProject || !runIdValue || !runStatusValue || !isActiveStatus(runStatusValue)) return
    const activeId = runIdValue
    let cancelled = false
    let timer: number | undefined
    const tick = async (): Promise<void> => {
      try {
        const next = await getIdeRun(projectId, activeId, offsetRef.current)
        if (cancelled) return
        if (next.reset) setOutput(next.output)
        else if (next.output) setOutput((prev) => prev + next.output)
        offsetRef.current = next.nextOffset
        setRun({ ...next, output: '' })
        if (isActiveStatus(next.status)) {
          timer = window.setTimeout(() => {
            void tick()
          }, POLL_INTERVAL_MS)
        } else {
          void refreshRuns()
          onChangedRef.current?.()
        }
      } catch (error) {
        if (cancelled) return
        setActionError(toolError(error))
        timer = window.setTimeout(() => {
          void tick()
        }, 1500)
      }
    }
    timer = window.setTimeout(() => {
      void tick()
    }, 300)
    return () => {
      cancelled = true
      if (timer !== undefined) window.clearTimeout(timer)
    }
  }, [hasProject, projectId, runIdValue, runStatusValue, refreshRuns])

  useEffect(() => {
    const element = consoleRef.current
    if (!element) return
    element.scrollTop = element.scrollHeight
  }, [output, runIdValue])

  // Drop debugger state whenever the selected run (or project) changes.
  useEffect(() => {
    debugReqSeqRef.current += 1
    bpPrefillDoneRef.current = false
    setDebug(null)
    setDebugError(null)
    setDebugLoadError(null)
    setDebugBusy(null)
    setBpFile('')
    setBpLine('')
    setEvalExpr('')
  }, [projectId, debugRunId])

  // Auto-refresh debugger status while a debug run with an inspector exists.
  // The first status read never attaches; attaching requires the explicit
  // "连接调试器" action so polling cannot disrupt the debug child.
  useEffect(() => {
    if (!hasProject || !debugRunId || !debugInspectorReady) return
    const runId = debugRunId
    let cancelled = false
    let timer: number | undefined
    const load = async (): Promise<void> => {
      const seq = debugReqSeqRef.current
      try {
        const snapshot = await getIdeDebugSnapshot(projectId, runId)
        if (cancelled || seq !== debugReqSeqRef.current) return
        setDebug(snapshot)
        setDebugLoadError(null)
      } catch (error) {
        if (cancelled || seq !== debugReqSeqRef.current) return
        setDebugLoadError(toolError(error))
      }
      if (!cancelled && debugRunActive) {
        timer = window.setTimeout(() => {
          void load()
        }, DEBUG_POLL_INTERVAL_MS)
      }
    }
    void load()
    return () => {
      cancelled = true
      if (timer !== undefined) window.clearTimeout(timer)
    }
  }, [hasProject, projectId, debugRunId, debugInspectorReady, debugRunActive, debugRefresh])

  // Offer the first project-relative frame file as the breakpoint path hint
  // once per selected run (never overwrite or refill after the user edits it).
  useEffect(() => {
    if (!debug || bpPrefillDoneRef.current) return
    const file = debug.callFrames.find((frame) => frame.file)?.file ?? null
    if (!file) return
    bpPrefillDoneRef.current = true
    setBpFile((prev) => (prev.trim().length > 0 ? prev : file))
  }, [debug])

  const selectedTest = useMemo(
    () => config?.testCandidates.find((item) => item.id === testId) ?? null,
    [config, testId],
  )
  const selectedDebug = useMemo(
    () => config?.debugCandidates.find((item) => item.id === debugId) ?? null,
    [config, debugId],
  )

  const start = async (kind: IdeRunKind): Promise<void> => {
    if (readOnly || controlsBusy || config?.projectId !== projectId || (config.root.worktreeId ?? '') !== worktreeId) return
    const candidateId = kind === 'test' ? testId : debugId
    if (!candidateId) {
      toast.warn(
        kind === 'test' ? '没有可用的测试命令' : '没有可用的调试入口',
        kind === 'test' ? '请刷新检测或添加自定义测试命令。' : '需要可执行的 JavaScript 入口文件。',
      )
      return
    }
    setAction(kind)
    setActionError(null)
    try {
      const started = await startIdeRun(projectId, {
        kind,
        candidateId,
        conversationId,
        ...(worktreeId ? { worktreeId } : {}),
      })
      offsetRef.current = started.nextOffset
      setOutput(started.output)
      setRun({ ...started, output: '' })
      toast.info(kind === 'test' ? '已启动测试运行' : '已启动调试会话', started.label)
      void refreshRuns()
    } catch (error) {
      setActionError(toolError(error))
      toast.error(kind === 'test' ? '无法启动测试运行' : '无法启动调试会话', error)
    } finally {
      setAction(null)
    }
  }

  const cancel = async (): Promise<void> => {
    if (!run || !isActiveStatus(run.status) || action !== null) return
    setAction('cancel')
    setActionError(null)
    try {
      const stopped = await cancelIdeRun(projectId, run.id)
      offsetRef.current = stopped.nextOffset
      setOutput(stopped.output)
      setRun({ ...stopped, output: '' })
      toast.info('运行已取消', stopped.label)
      void refreshRuns()
    } catch (error) {
      setActionError(toolError(error))
      toast.error('取消运行失败', error)
    } finally {
      setAction(null)
    }
  }

  const selectRun = async (selectedRunId: string): Promise<void> => {
    if (action === 'cancel') return
    setActionError(null)
    try {
      const snapshot = await getIdeRun(projectId, selectedRunId)
      offsetRef.current = snapshot.nextOffset
      setOutput(snapshot.output)
      setRun({ ...snapshot, output: '' })
    } catch (error) {
      setActionError(toolError(error))
    }
  }

  const saveCustomCommands = async (
    nextCommands: Array<{ name: string; command: string; args: string[] }>,
    successMessage: string,
  ): Promise<boolean> => {
    if (readOnly || controlsBusy || config?.projectId !== projectId) return false
    setConfigBusy(true)
    setActionError(null)
    try {
      // This endpoint replaces the whole list. Check the rendered snapshot
      // against the selected project again before sending a replacement.
      const latest = await getIdeConfig(projectId, { conversationId, ...(worktreeId ? { worktreeId } : {}) })
      if (latest.projectId !== projectId || (latest.root.worktreeId ?? '') !== worktreeId ||
        JSON.stringify(latest.customCommands) !== JSON.stringify(config.customCommands)) {
        setConfigSeq((value) => value + 1)
        throw new Error('命令列表已变化，请核对刷新后的列表再操作。')
      }
      const result = await updateIdeConfig(projectId, { customCommands: nextCommands })
      setConfigLoading(true)
      setConfigSeq((value) => value + 1)
      void refreshRuns()
      toast.success(successMessage, `${projectCode || projectId} · 现有 ${result.customCommands.length} 条自定义命令`)
      return true
    } catch (error) {
      setActionError(toolError(error))
      toast.error('保存自定义命令失败', error)
      return false
    } finally {
      setConfigBusy(false)
    }
  }

  const addCustomCommand = async (): Promise<void> => {
    if (readOnly || controlsBusy) return
    const name = customName.trim()
    const command = customCommand.trim()
    const args = customArgs
      .split(/\r?\n/)
      .map((line) => line.trim())
      .filter((line) => line.length > 0)
    if (!name || !command) {
      toast.warn('请填写命令名称和可执行文件', '参数可选，每行一个参数。')
      return
    }
    const existing = (config?.customCommands ?? []).map((item) => ({
      name: item.name,
      command: item.command,
      args: item.args,
    }))
    const ok = await saveCustomCommands([...existing, { name, command, args }], '已添加自定义测试命令')
    if (ok) {
      updateDraft({ ...draft, name: '', args: '' })
    }
  }

  const removeCustomCommand = async (id: string): Promise<void> => {
    if (readOnly || controlsBusy || !config?.customCommands.some((item) => item.id === id)) return
    const existing = config.customCommands
      .filter((item) => item.id !== id)
      .map((item) => ({ name: item.name, command: item.command, args: item.args }))
    await saveCustomCommands(existing, '已移除自定义测试命令')
    setRemoveId(null)
  }

  const debugAct = async (next: IdeDebugActionInput): Promise<void> => {
    if (!debugRunId || debugBusy !== null || readOnly) return
    setDebugBusy(next.action)
    setDebugError(null)
    try {
      const snapshot = await runIdeDebugAction(projectId, debugRunId, next)
      debugReqSeqRef.current += 1
      setDebug(snapshot)
      setDebugRefresh((value) => value + 1)
    } catch (error) {
      setDebugError(toolError(error))
      toast.error('调试器操作失败', error)
      setDebugRefresh((value) => value + 1)
    } finally {
      setDebugBusy(null)
    }
  }

  const submitBreakpoint = (): void => {
    if (!debugRunId || debugBusy !== null || readOnly) return
    const file = bpFile.trim()
    const line = Number(bpLine.trim())
    if (!file) {
      toast.warn('请填写断点文件', '使用相对当前运行根目录的路径，例如 server.js。')
      return
    }
    if (!Number.isInteger(line) || line < 1 || line > 1_000_000) {
      toast.warn('断点行号无效', '请输入从 1 开始的正整数行号。')
      return
    }
    void debugAct({ action: 'set_breakpoint', path: file, lineNumber: line })
  }

  const submitEval = (): void => {
    if (!debugRunId || debugBusy !== null || readOnly) return
    const expression = evalExpr.trim()
    if (!expression) return
    setEvalExpr('')
    void debugAct({ action: 'evaluate', expression })
  }

  const refreshDebug = (): void => {
    setDebugRefresh((value) => value + 1)
  }

  const copyInspector = async (url: string): Promise<void> => {
    try {
      if (navigator.clipboard?.writeText) {
        await navigator.clipboard.writeText(url)
        toast.info('已复制 Inspector 地址', url)
      } else {
        toast.warn('当前环境不支持剪贴板', url)
      }
    } catch {
      toast.warn('复制失败，请手动选择地址', url)
    }
  }

  const displayOutput =
    output.length > MAX_RENDER_OUTPUT ? output.slice(output.length - MAX_RENDER_OUTPUT) : output

  if (!hasProject) return null

  return (
    <div className="ide-panel">
      <section className="mt-card" aria-label="测试与调试">
        <div className="mt-card__head">
          <h4 className="mt-title">
            <FlaskConical size={14} aria-hidden="true" /> 测试与调试
          </h4>
          {projectCode ? <Pill tone="neutral">{projectCode}</Pill> : null}
          {configLoading ? (
            <span className="mt-meta-text" role="status">
              <LoaderCircle size={12} className="mt-spin" aria-hidden="true" /> 检测中…
            </span>
          ) : null}
          <span className="mt-grow" />
          <button
            type="button"
            className="mt-icon-btn"
            onClick={() => setConfigSeq((value) => value + 1)}
            disabled={configLoading || controlsBusy}
            aria-label="重新检测测试与调试配置"
            title="重新检测测试与调试配置"
          >
            <RefreshCw size={14} className={configLoading ? 'mt-spin' : undefined} aria-hidden="true" />
          </button>
        </div>

        {readOnly ? (
          <Notice tone="warn">历史回放模式下不能启动测试或调试运行，仍可查看运行历史。</Notice>
        ) : null}
        {configError ? <Notice tone="error">{configError}</Notice> : null}

        {config ? (
          <>
            <div className="mt-row ide-location">
              {worktrees.length > 0 ? (
                <label className="mt-pick mt-pick--grow ide-pick">
                  <Terminal size={14} aria-hidden="true" />
                  <span className="mt-sr-only">运行位置</span>
                  <select
                    className="mt-select"
                    aria-label="运行位置"
                    value={worktreeId}
                    onChange={(event) => {
                      setWorktreeId(event.target.value)
                      setActionError(null)
                    }}
                    disabled={controlsBusy}
                  >
                    <option value="">项目根目录（{projectCode || config.root.label}）</option>
                    {worktrees.map((item) => (
                      <option key={item.id} value={item.id}>
                        {worktreeLabel(item)}
                      </option>
                    ))}
                  </select>
                </label>
              ) : (
                <span className="mt-meta-text">
                  <Terminal size={12} aria-hidden="true" /> 运行位置：
                  {config.root.kind === 'worktree' ? `工作树 ${config.root.label}` : '项目根目录'}
                </span>
              )}
              {config.detection.languages.length > 0 ? (
                <span className="mt-meta-text">已检测：{config.detection.languages.join(' / ')}</span>
              ) : null}
            </div>

            <div className="ide-run-row">
              <label className="mt-pick mt-pick--grow ide-pick">
                <FlaskConical size={14} aria-hidden="true" />
                <span className="mt-sr-only">测试命令</span>
                <select
                  className="mt-select"
                  aria-label="测试命令"
                  value={testId}
                  onChange={(event) => setTestId(event.target.value)}
                  disabled={controlsBusy || config.testCandidates.length === 0}
                >
                  {config.testCandidates.length === 0 ? <option value="">未检测到测试命令</option> : null}
                  {config.testCandidates.map((candidate) => (
                    <option key={candidate.id} value={candidate.id}>
                      {candidate.label}
                      {candidate.source === 'custom' ? '（自定义）' : ''}
                    </option>
                  ))}
                </select>
              </label>
              <button
                type="button"
                className="mt-btn mt-primary"
                onClick={() => void start('test')}
                disabled={controlsBusy || readOnly || !testId}
                title={selectedTest ? `运行 ${displayCommand(selectedTest.command, selectedTest.args)}` : '没有可运行的测试命令'}
              >
                {action === 'test' ? (
                  <LoaderCircle size={14} className="mt-spin" aria-hidden="true" />
                ) : (
                  <Play size={14} aria-hidden="true" />
                )}
                运行测试
              </button>
            </div>
            {selectedTest ? (
              <code className="ide-command" title={displayCommand(selectedTest.command, selectedTest.args)}>
                {displayCommand(selectedTest.command, selectedTest.args)}
              </code>
            ) : (
              <p className="mt-muted mt-small">
                未检测到可运行的测试命令（支持 package.json 的 test / test:*、pytest、go test、cargo
                test）；可在下方添加自定义命令。
              </p>
            )}

            <div className="mt-divider" role="separator" />

            <div className="ide-run-row">
              <label className="mt-pick mt-pick--grow ide-pick">
                <Bug size={14} aria-hidden="true" />
                <span className="mt-sr-only">调试入口</span>
                <select
                  className="mt-select"
                  aria-label="调试入口"
                  value={debugId}
                  onChange={(event) => setDebugId(event.target.value)}
                  disabled={controlsBusy || config.debugCandidates.length === 0}
                >
                  {config.debugCandidates.length === 0 ? (
                    <option value="">未检测到可调试的 Node 入口</option>
                  ) : null}
                  {config.debugCandidates.map((candidate) => (
                    <option key={candidate.id} value={candidate.id}>
                      {candidate.entry} · {candidate.source}
                    </option>
                  ))}
                </select>
              </label>
              <button
                type="button"
                className="mt-btn"
                onClick={() => void start('debug')}
                disabled={controlsBusy || readOnly || !debugId}
                title={
                  selectedDebug
                    ? `启动 node --inspect-brk=127.0.0.1:<port> ${selectedDebug.entry}`
                    : '没有可用的调试入口'
                }
              >
                {action === 'debug' ? (
                  <LoaderCircle size={14} className="mt-spin" aria-hidden="true" />
                ) : (
                  <Bug size={14} aria-hidden="true" />
                )}
                运行调试
              </button>
            </div>
            {selectedDebug ? (
              <code className="ide-command" title="端口由系统自动分配，实际 ws:// 地址显示在运行输出中">
                node --inspect-brk=127.0.0.1:&lt;port&gt; {selectedDebug.entry}
              </code>
            ) : (
              <p className="mt-muted mt-small">
                调试会话需要可执行的 JavaScript 入口（.js / .mjs / .cjs）；当前未检测到可用入口。
              </p>
            )}
            {config.debugCandidates.length > 0 ? (
              <p className="mt-muted mt-small">
                调试会启动真实的 Node Inspector 进程并暂停在入口等待连接；运行后可在“调试器”面板中连接（Node
                Inspector / CDP，非 DAP），设置断点、单步、查看调用栈/作用域变量或求值，也可用输出中的 ws://
                地址连接外部 Chrome DevTools。
              </p>
            ) : null}
          </>
        ) : !configLoading && !configError ? (
          <p className="mt-muted mt-small">尚未检测到项目配置。</p>
        ) : null}

        {actionError ? <Notice tone="error">{actionError}</Notice> : null}
      </section>

      {run ? (
        <section className="mt-card" aria-label="运行状态">
          <div className="mt-card__head">
            <h4 className="mt-title">
              {run.kind === 'test' ? (
                <FlaskConical size={14} aria-hidden="true" />
              ) : (
                <Bug size={14} aria-hidden="true" />
              )}
              {run.kind === 'test' ? '测试运行' : '调试会话'}
            </h4>
            <Pill tone={statusTone(run.status)}>
              {isActiveStatus(run.status) ? (
                <LoaderCircle size={11} className="mt-spin" aria-hidden="true" />
              ) : null}
              {statusLabel(run.status, run.kind)}
            </Pill>
            <span className="mt-meta-text">耗时 {formatDuration(run.durationMs)}</span>
            {run.exitCode !== null ? (
              <span className="mt-meta-text">
                退出码 <code className="mt-code">{run.exitCode}</code>
              </span>
            ) : null}
            {run.truncated ? <Pill tone="warn">输出已截断</Pill> : null}
            <span className="mt-grow" />
            {activeRun ? (
              <button
                type="button"
                className="mt-btn mt-btn-danger ide-btn-sm"
                onClick={() => void cancel()}
                disabled={action !== null}
              >
                {action === 'cancel' ? (
                  <LoaderCircle size={13} className="mt-spin" aria-hidden="true" />
                ) : (
                  <Square size={13} aria-hidden="true" />
                )}
                取消运行
              </button>
            ) : null}
          </div>

          <div className="mt-fact ide-run-meta">
            <code className="ide-command" title={run.displayCommand}>
              {run.displayCommand}
            </code>
            {run.summary ? (
              <Pill tone={run.summary.failed > 0 ? 'danger' : 'ok'}>
                {run.summary.passed} 通过 · {run.summary.failed} 失败
                {run.summary.skipped > 0 ? ` · ${run.summary.skipped} 跳过` : ''}
              </Pill>
            ) : null}
            <span className="mt-meta-text">位置 {run.root.label}</span>
            {run.endedAt ? <span className="mt-meta-text">结束于 {formatTime(run.endedAt)}</span> : null}
          </div>

          {run.kind === 'debug' && run.inspector ? (
            <Notice tone="ok">
              <div className="ide-inspector">
                <span>
                  Inspector 已监听：<code className="mt-code">{run.inspector.url}</code>
                </span>
                <button
                  type="button"
                  className="mt-mini"
                  onClick={() => void copyInspector(run.inspector!.url)}
                  title="复制 Inspector 地址"
                >
                  复制地址
                </button>
              </div>
            </Notice>
          ) : null}
          {run.kind === 'debug' && !run.inspector && activeRun ? (
            <Notice tone="info">正在等待 Node Inspector 输出 ws:// 调试地址…</Notice>
          ) : null}
          {run.errorMessage ? (
            <Notice tone={run.status === 'failed' || run.status === 'timed_out' ? 'error' : 'info'}>
              {describeError(run.errorMessage, run.timeoutMs)}
            </Notice>
          ) : null}

          {showDebugger ? (
            <section className="ide-debug" aria-label="内置调试器">
              <div className="ide-debug__head">
                <h5 className="ide-debug__title">
                  <Bug size={13} aria-hidden="true" /> 内置调试器
                </h5>
                <Pill tone="neutral">CDP · Node Inspector</Pill>
                {debug ? (
                  debug.connected ? (
                    <Pill tone={debug.paused ? 'warn' : 'ok'}>{debug.paused ? '已暂停' : '运行中'}</Pill>
                  ) : debug.connecting ? (
                    <Pill tone="accent">
                      <LoaderCircle size={11} className="mt-spin" aria-hidden="true" /> 连接中…
                    </Pill>
                  ) : (
                    <Pill tone="neutral">未连接</Pill>
                  )
                ) : (
                  <Pill tone="neutral">
                    <LoaderCircle size={11} className="mt-spin" aria-hidden="true" /> 读取状态…
                  </Pill>
                )}
                <span className="mt-grow" />
                <button
                  type="button"
                  className="mt-icon-btn"
                  onClick={refreshDebug}
                  disabled={debugBusy !== null}
                  aria-label="刷新调试器状态"
                  title="刷新调试器状态"
                >
                  <RefreshCw size={13} aria-hidden="true" />
                </button>
              </div>

              {!debugRunActive ? (
                <Notice tone="info">调试运行已结束，内置调试器已断开，不能再执行调试操作。</Notice>
              ) : null}
              {debugError && debugRunActive ? <Notice tone="error">{debugError}</Notice> : null}
              {debugLoadError ? <Notice tone="warn">{debugLoadError}</Notice> : null}
              {debug?.error ? <Notice tone="warn">{debug.error}</Notice> : null}
              {!debug && !debugLoadError ? <p className="mt-muted mt-small">正在读取调试器状态…</p> : null}

              {debugRunActive && debug && !debug.connected ? (
                <div className="ide-debug__connect">
                  <button
                    type="button"
                    className="mt-btn mt-primary ide-btn-sm"
                    onClick={() => void debugAct({ action: 'connect' })}
                    disabled={debugBusy !== null || readOnly || debug.connecting}
                  >
                    {debugBusy === 'connect' || debug.connecting ? (
                      <LoaderCircle size={13} className="mt-spin" aria-hidden="true" />
                    ) : (
                      <PlugZap size={13} aria-hidden="true" />
                    )}
                    连接调试器
                  </button>
                  <span className="mt-meta-text">
                    {debug.connecting
                      ? '正在附加到 Node Inspector…'
                      : '通过 CDP 附加到该运行的 Node Inspector；附加后会停在入口或已设置的断点处。'}
                  </span>
                </div>
              ) : null}

              {debug && debug.connected ? (
                <div className="ide-debug__controls" role="group" aria-label="调试控制">
                  {debug.paused ? (
                    <>
                      <button
                        type="button"
                        className="mt-btn mt-primary ide-btn-sm"
                        onClick={() => void debugAct({ action: 'resume' })}
                        disabled={debugBusy !== null || readOnly}
                        title="继续运行"
                      >
                        {debugBusy === 'resume' ? (
                          <LoaderCircle size={13} className="mt-spin" aria-hidden="true" />
                        ) : (
                          <Play size={13} aria-hidden="true" />
                        )}
                        继续
                      </button>
                      <button
                        type="button"
                        className="mt-btn ide-btn-sm"
                        onClick={() => void debugAct({ action: 'step_over' })}
                        disabled={debugBusy !== null || readOnly}
                        title="单步跳过：执行当前行，不进入函数调用"
                      >
                        {debugBusy === 'step_over' ? (
                          <LoaderCircle size={13} className="mt-spin" aria-hidden="true" />
                        ) : (
                          <StepForward size={13} aria-hidden="true" />
                        )}
                        单步跳过
                      </button>
                      <button
                        type="button"
                        className="mt-btn ide-btn-sm"
                        onClick={() => void debugAct({ action: 'step_into' })}
                        disabled={debugBusy !== null || readOnly}
                        title="单步进入：遇到函数调用时进入函数"
                      >
                        {debugBusy === 'step_into' ? (
                          <LoaderCircle size={13} className="mt-spin" aria-hidden="true" />
                        ) : (
                          <CornerDownRight size={13} aria-hidden="true" />
                        )}
                        单步进入
                      </button>
                      <button
                        type="button"
                        className="mt-btn ide-btn-sm"
                        onClick={() => void debugAct({ action: 'step_out' })}
                        disabled={debugBusy !== null || readOnly}
                        title="单步跳出：执行完当前函数并返回调用处"
                      >
                        {debugBusy === 'step_out' ? (
                          <LoaderCircle size={13} className="mt-spin" aria-hidden="true" />
                        ) : (
                          <CornerUpRight size={13} aria-hidden="true" />
                        )}
                        单步跳出
                      </button>
                    </>
                  ) : (
                    <button
                      type="button"
                      className="mt-btn ide-btn-sm"
                      onClick={() => void debugAct({ action: 'pause' })}
                      disabled={debugBusy !== null || readOnly}
                      title="暂停执行"
                    >
                      {debugBusy === 'pause' ? (
                        <LoaderCircle size={13} className="mt-spin" aria-hidden="true" />
                      ) : (
                        <Pause size={13} aria-hidden="true" />
                      )}
                      暂停
                    </button>
                  )}
                  {debug.paused && debug.pauseReason ? (
                    <span className="mt-meta-text">
                      暂停原因：<code className="mt-code">{debug.pauseReason}</code>
                    </span>
                  ) : null}
                </div>
              ) : null}

              {debug ? (
                <>
                  <div className="ide-debug__section">
                    <div className="ide-debug__section-head">
                      <span className="ide-debug__label">调用栈</span>
                      {debug.paused ? (
                        <span className="mt-meta-text">{debug.callFrames.length} 帧</span>
                      ) : null}
                    </div>
                    {debug.paused && debug.callFrames.length > 0 ? (
                      <ol className="ide-debug__frames">
                        {debug.callFrames.map((frame, frameIndex) => (
                          <li
                            key={`${frameIndex}-${frame.functionName}-${frame.url}-${frame.lineNumber}`}
                            className={`ide-debug__frame${frameIndex === 0 ? ' is-top' : ''}`}
                          >
                            <div className="ide-debug__frame-head">
                              <span className="ide-debug__fn">{frame.functionName || '(anonymous)'}</span>
                              <span className="ide-debug__loc" title={frame.url || undefined}>
                                {frame.file ?? (frame.url || 'unknown')}:{frame.lineNumber}:{frame.columnNumber}
                              </span>
                            </div>
                            {frame.scopes.length > 0 ? (
                              frameIndex === 0 ? (
                                <div className="ide-debug__scopes">
                                  {frame.scopes.map((scope, scopeIndex) => (
                                    <div
                                      key={`${scopeIndex}-${scope.type}-${scope.name}`}
                                      className="ide-debug__scope"
                                    >
                                      <div className="ide-debug__scope-name">
                                        {scope.type}
                                        {scope.name ? ` · ${scope.name}` : ''}
                                      </div>
                                      {scope.variables.length > 0 ? (
                                        <ul className="ide-debug__vars">
                                          {scope.variables.map((variable, variableIndex) => (
                                            <li
                                              key={`${variableIndex}-${variable.name}`}
                                              className="ide-debug__var"
                                            >
                                              <span className="ide-debug__var-name">{variable.name}</span>
                                              <span className="ide-debug__var-type">{variable.type}</span>
                                              <span
                                                className={`ide-debug__var-value${variable.redacted ? ' is-redacted' : ''}`}
                                                title={variable.value}
                                              >
                                                {variable.redacted ? '[REDACTED]' : variable.value}
                                              </span>
                                            </li>
                                          ))}
                                        </ul>
                                      ) : (
                                        <span className="ide-debug__scope-empty">
                                          {scope.type === 'global' ? '全局作用域未展开' : '无变量'}
                                        </span>
                                      )}
                                      {scope.variablesTruncated ? (
                                        <span className="ide-debug__scope-note">
                                          变量较多，仅显示前 {scope.variables.length} 个
                                        </span>
                                      ) : null}
                                    </div>
                                  ))}
                                </div>
                              ) : (
                                <details className="ide-debug__scopes ide-debug__scopes--fold">
                                  <summary>作用域与变量（{frame.scopes.length}）</summary>
                                  {frame.scopes.map((scope, scopeIndex) => (
                                    <div
                                      key={`${scopeIndex}-${scope.type}-${scope.name}`}
                                      className="ide-debug__scope"
                                    >
                                      <div className="ide-debug__scope-name">
                                        {scope.type}
                                        {scope.name ? ` · ${scope.name}` : ''}
                                      </div>
                                      {scope.variables.length > 0 ? (
                                        <ul className="ide-debug__vars">
                                          {scope.variables.map((variable, variableIndex) => (
                                            <li
                                              key={`${variableIndex}-${variable.name}`}
                                              className="ide-debug__var"
                                            >
                                              <span className="ide-debug__var-name">{variable.name}</span>
                                              <span className="ide-debug__var-type">{variable.type}</span>
                                              <span
                                                className={`ide-debug__var-value${variable.redacted ? ' is-redacted' : ''}`}
                                                title={variable.value}
                                              >
                                                {variable.redacted ? '[REDACTED]' : variable.value}
                                              </span>
                                            </li>
                                          ))}
                                        </ul>
                                      ) : (
                                        <span className="ide-debug__scope-empty">
                                          {scope.type === 'global' ? '全局作用域未展开' : '无变量'}
                                        </span>
                                      )}
                                    </div>
                                  ))}
                                </details>
                              )
                            ) : null}
                          </li>
                        ))}
                      </ol>
                    ) : (
                      <p className="mt-muted mt-small">
                        {debug.paused
                          ? '正在读取调用栈与作用域…'
                          : debug.connected
                            ? '运行中；命中 breakpoint 或点击“暂停”后显示调用栈。'
                            : '未连接调试器。'}
                      </p>
                    )}
                  </div>

                  <div className="ide-debug__section">
                    <div className="ide-debug__section-head">
                      <span className="ide-debug__label">断点</span>
                      <span className="mt-meta-text">{debug.breakpoints.length} 个</span>
                    </div>
                    {debug.breakpoints.length > 0 ? (
                      <ul className="ide-debug__bps">
                        {debug.breakpoints.map((breakpoint) => (
                          <li key={breakpoint.breakpointId} className="ide-debug__bp">
                            <Crosshair size={12} aria-hidden="true" />
                            <code className="ide-debug__bp-loc" title={breakpoint.url}>
                              {breakpoint.file ?? breakpoint.url}:{breakpoint.lineNumber}
                            </code>
                            <Pill tone={breakpoint.locations.length > 0 ? 'ok' : 'neutral'}>
                              {breakpoint.locations.length > 0 ? '已解析' : '待解析'}
                            </Pill>
                            <button
                              type="button"
                              className="mt-icon-btn"
                              onClick={() =>
                                void debugAct({
                                  action: 'remove_breakpoint',
                                  breakpointId: breakpoint.breakpointId,
                                })
                              }
                              disabled={debugControlsDisabled}
                              aria-label={`移除断点 ${breakpoint.file ?? breakpoint.url}:${breakpoint.lineNumber}`}
                              title="移除断点"
                            >
                              {debugBusy === 'remove_breakpoint' ? (
                                <LoaderCircle size={12} className="mt-spin" aria-hidden="true" />
                              ) : (
                                <X size={12} aria-hidden="true" />
                              )}
                            </button>
                          </li>
                        ))}
                      </ul>
                    ) : (
                      <p className="mt-muted mt-small">还没有断点。</p>
                    )}
                    <form
                      className="ide-debug__form"
                      onSubmit={(event) => {
                        event.preventDefault()
                        submitBreakpoint()
                      }}
                    >
                      <label className="ide-debug__field ide-debug__field--grow">
                        <span className="mt-sr-only">断点文件（相对运行根目录）</span>
                        <input
                          className="mt-input"
                          value={bpFile}
                          onChange={(event) => setBpFile(event.target.value)}
                          placeholder="相对路径，例如 server.js"
                          maxLength={300}
                          spellCheck={false}
                          autoComplete="off"
                          disabled={debugControlsDisabled}
                          aria-label="断点文件（相对运行根目录）"
                        />
                      </label>
                      <label className="ide-debug__field ide-debug__field--line">
                        <span className="mt-sr-only">断点行号</span>
                        <input
                          className="mt-input"
                          value={bpLine}
                          onChange={(event) => setBpLine(event.target.value)}
                          placeholder="行号"
                          inputMode="numeric"
                          maxLength={7}
                          disabled={debugControlsDisabled}
                          aria-label="断点行号"
                        />
                      </label>
                      <button
                        type="submit"
                        className="mt-btn ide-btn-sm"
                        disabled={
                          debugControlsDisabled ||
                          bpFile.trim().length === 0 ||
                          bpLine.trim().length === 0
                        }
                      >
                        {debugBusy === 'set_breakpoint' ? (
                          <LoaderCircle size={13} className="mt-spin" aria-hidden="true" />
                        ) : (
                          <Plus size={13} aria-hidden="true" />
                        )}
                        添加断点
                      </button>
                    </form>
                    <p className="mt-muted mt-small">
                      行号从 1 开始；文件路径相对当前调试运行的项目/工作树根目录，仅接受根目录内的文件。
                    </p>
                  </div>

                  <div className="ide-debug__section">
                    <div className="ide-debug__section-head">
                      <span className="ide-debug__label">表达式求值</span>
                      {debug.connected ? (
                        <span className="mt-meta-text">
                          {debug.paused ? '在暂停的调用帧上求值' : '在全局上下文求值'}
                        </span>
                      ) : null}
                    </div>
                    <form
                      className="ide-debug__form"
                      onSubmit={(event) => {
                        event.preventDefault()
                        submitEval()
                      }}
                    >
                      <label className="ide-debug__field ide-debug__field--grow">
                        <span className="mt-sr-only">JavaScript 表达式</span>
                        <input
                          className="mt-input"
                          value={evalExpr}
                          onChange={(event) => setEvalExpr(event.target.value)}
                          placeholder={debug.paused ? "例如：label + ':' + retries" : '例如：process.version'}
                          maxLength={2000}
                          spellCheck={false}
                          autoComplete="off"
                          disabled={debugControlsDisabled}
                          aria-label="JavaScript 表达式"
                        />
                      </label>
                      <button
                        type="submit"
                        className="mt-btn ide-btn-sm"
                        disabled={debugControlsDisabled || evalExpr.trim().length === 0}
                      >
                        {debugBusy === 'evaluate' ? (
                          <LoaderCircle size={13} className="mt-spin" aria-hidden="true" />
                        ) : (
                          <Send size={13} aria-hidden="true" />
                        )}
                        求值
                      </button>
                    </form>
                    {debug.recentOutput.length > 0 ? (
                      <div
                        className="ide-debug__log"
                        role="log"
                        aria-label="调试器控制台与求值输出"
                        tabIndex={0}
                      >
                        {debug.recentOutput.map((entry, index) => (
                          <div
                            key={`${index}-${entry.at}-${entry.kind}`}
                            className={`ide-debug__log-entry is-${entry.kind}${entry.level === 'error' ? ' is-error' : ''}`}
                          >
                            <span className="ide-debug__log-kind">{debugOutputLabel(entry)}</span>
                            <span className="ide-debug__log-text">{entry.text}</span>
                          </div>
                        ))}
                      </div>
                    ) : (
                      <p className="mt-muted mt-small">尚无控制台或求值输出。</p>
                    )}
                    <p className="mt-muted mt-small">
                      求值会真实执行 JavaScript；敏感名称/令牌样式的值会被服务端脱敏显示。
                    </p>
                  </div>
                </>
              ) : null}
            </section>
          ) : null}

          <pre ref={consoleRef} className="ide-console" tabIndex={0} aria-label="运行输出">
            {displayOutput || (activeRun ? '等待输出…' : '（无输出）')}
          </pre>
          {output.length > MAX_RENDER_OUTPUT ? (
            <p className="mt-muted mt-small">
              输出较长，仅显示末尾 {MAX_RENDER_OUTPUT.toLocaleString('en-US')} 个字符（服务端已按上限保留末尾输出）。
            </p>
          ) : null}

          {run.kind === 'debug' && run.limitations.length > 0 ? (
            <details className="ide-more">
              <summary>
                <ChevronDown size={13} aria-hidden="true" /> 调试能力说明与限制
              </summary>
              <ul className="ide-limitations">
                {run.limitations.map((line, index) => (
                  <li key={index}>{line}</li>
                ))}
              </ul>
            </details>
          ) : null}
        </section>
      ) : null}

      <section className="mt-card" aria-label="运行历史">
        <div className="mt-card__head">
          <h4 className="mt-title">
            <ListChecks size={14} aria-hidden="true" /> 运行历史
          </h4>
          {runsLoading ? (
            <LoaderCircle size={12} className="mt-spin" aria-hidden="true" />
          ) : null}
          <span className="mt-grow" />
          <button
            type="button"
            className="mt-mini"
            onClick={() => void refreshRuns()}
            disabled={runsLoading}
          >
            <RefreshCw size={12} aria-hidden="true" /> 刷新
          </button>
        </div>
        {runsError ? <Notice tone="warn">{runsError}</Notice> : null}
        {runs.length === 0 ? (
          <p className="mt-muted mt-small">暂无运行记录。</p>
        ) : (
          <ul className="ide-history">
            {runs.map((item) => {
              const selected = run?.id === item.id
              return (
                <li key={item.id}>
                  <button
                    type="button"
                    className={`ide-history__item${selected ? ' is-selected' : ''}`}
                    aria-pressed={selected}
                    onClick={() => void selectRun(item.id)}
                  >
                    <span className="ide-history__kind">{item.kind === 'test' ? '测试' : '调试'}</span>
                    <span className="ide-history__label" title={item.displayCommand}>
                      {item.label}
                    </span>
                    <Pill tone={statusTone(item.status)}>{statusLabel(item.status, item.kind)}</Pill>
                    <span className="ide-history__meta">
                      {formatTime(item.createdAt)}
                      {item.durationMs !== null ? ` · ${formatDuration(item.durationMs)}` : ''}
                    </span>
                  </button>
                </li>
              )
            })}
          </ul>
        )}
      </section>

      {config ? (
        <section className="mt-card" aria-label="自定义测试命令">
          <details className="ide-more ide-custom">
            <summary>
              <Wrench size={13} aria-hidden="true" /> 自定义测试命令（{config.customCommands.length}）
            </summary>
            {config.customCommands.length > 0 ? (
              <ul className="ide-custom__list">
                {config.customCommands.map((item) => (
                  <li key={item.id} className="ide-custom__item">
                    <span className="ide-custom__name">{item.name}</span>
                    <code className="ide-command" title={displayCommand(item.command, item.args)}>
                      {displayCommand(item.command, item.args)}
                    </code>
                    <button
                      type="button"
                      className="mt-icon-btn"
                      onClick={() => setRemoveId(item.id)}
                      disabled={controlsBusy || readOnly}
                      aria-label={`移除自定义命令 ${item.name}`}
                      title="移除"
                    >
                      <Trash2 size={13} aria-hidden="true" />
                    </button>
                  </li>
                ))}
              </ul>
            ) : (
              <p className="mt-muted mt-small">还没有自定义命令。</p>
            )}
            <form
              className="ide-custom__form"
              onSubmit={(event) => {
                event.preventDefault()
                void addCustomCommand()
              }}
            >
              <div className="ide-custom__grid">
                <label className="mt-field">
                  <span className="ide-field-label">名称</span>
                  <input
                    className="mt-input"
                    value={customName}
                    onChange={(event) => updateDraft({ ...draft, name: event.target.value })}
                    placeholder="例如：单元测试（自定义）"
                    maxLength={80}
                    disabled={controlsBusy || readOnly}
                    autoComplete="off"
                  />
                </label>
                <label className="mt-field">
                  <span className="ide-field-label">可执行文件</span>
                  <input
                    className="mt-input"
                    value={customCommand}
                    onChange={(event) => updateDraft({ ...draft, command: event.target.value })}
                    placeholder="node"
                    maxLength={64}
                    disabled={controlsBusy || readOnly}
                    spellCheck={false}
                    autoComplete="off"
                  />
                </label>
              </div>
              <label className="mt-field">
                <span className="ide-field-label">参数（每行一个）</span>
                <textarea
                  className="mt-input ide-textarea"
                  value={customArgs}
                  onChange={(event) => updateDraft({ ...draft, args: event.target.value })}
                  placeholder={'-e\nconsole.log("hello")'}
                  rows={3}
                  disabled={controlsBusy || readOnly}
                  spellCheck={false}
                />
              </label>
              <p className="mt-muted mt-small">
                可执行文件仅限裸命令名（如 node、npm、pytest、go、cargo），不接受路径或 shell；参数按行拆分为独立参数，不经过 shell
                解释。
              </p>
              <div className="mt-row">
                <button
                  type="submit"
                  className="mt-btn"
                  disabled={
                    controlsBusy || readOnly || customName.trim().length === 0 || customCommand.trim().length === 0
                  }
                >
                  {configBusy ? (
                    <LoaderCircle size={14} className="mt-spin" aria-hidden="true" />
                  ) : (
                    <Plus size={14} aria-hidden="true" />
                  )}
                  添加命令
                </button>
              </div>
            </form>
            {commandToRemove ? (
              <ConfirmDialog
                title="移除自定义测试命令？"
                message={`将从项目 ${projectCode || projectId} 移除“${commandToRemove.name}”。`}
                confirmLabel="移除命令"
                tone="danger"
                busy={configBusy}
                disabled={controlsBusy || readOnly}
                onClose={() => setRemoveId(null)}
                onConfirm={() => void removeCustomCommand(commandToRemove.id)}
              >
                <code className="ide-command">{displayCommand(commandToRemove.command, commandToRemove.args)}</code>
              </ConfirmDialog>
            ) : null}
          </details>
        </section>
      ) : null}
    </div>
  )
}
