import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import {
  Bug,
  ChevronDown,
  FlaskConical,
  ListChecks,
  LoaderCircle,
  Play,
  Plus,
  RefreshCw,
  Square,
  Terminal,
  Trash2,
  Wrench,
} from 'lucide-react'
import {
  cancelIdeRun,
  getIdeConfig,
  getIdeRun,
  listIdeRuns,
  startIdeRun,
  updateIdeConfig,
  type IdeProjectConfig,
  type IdeRunKind,
  type IdeRunSnapshot,
  type IdeRunStatus,
} from './ideRunApi'
import { listProjectWorktrees, type StudioWorktreeItem } from './gitWorktreesApi'
import { Notice, Pill, toolError, useToolToast, type PillTone } from './shared'
import './ide-test.css'

const MAX_RENDER_OUTPUT = 120_000
const POLL_INTERVAL_MS = 450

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

export default function IdeTestPanel({
  conversationId,
  projectId,
  projectCode,
  readOnly = false,
  onChanged,
}: IdeTestPanelProps) {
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

  const [customName, setCustomName] = useState('')
  const [customCommand, setCustomCommand] = useState('node')
  const [customArgs, setCustomArgs] = useState('')

  const hasProject = projectId.trim().length > 0
  const activeRun = run !== null && isActiveStatus(run.status)
  const busy = action !== null || activeRun
  const controlsBusy = busy || configBusy

  // Switch project/conversation: drop the previous selection and output.
  useEffect(() => {
    setRun(null)
    setOutput('')
    offsetRef.current = 0
    setActionError(null)
    setRuns([])
  }, [projectId, conversationId])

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

  const selectedTest = useMemo(
    () => config?.testCandidates.find((item) => item.id === testId) ?? null,
    [config, testId],
  )
  const selectedDebug = useMemo(
    () => config?.debugCandidates.find((item) => item.id === debugId) ?? null,
    [config, debugId],
  )

  const start = async (kind: IdeRunKind): Promise<void> => {
    if (readOnly || controlsBusy) return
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
    setConfigBusy(true)
    setActionError(null)
    try {
      const result = await updateIdeConfig(projectId, { customCommands: nextCommands })
      setConfigSeq((value) => value + 1)
      void refreshRuns()
      toast.success(successMessage, `当前共 ${result.customCommands.length} 条自定义命令`)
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
      setCustomName('')
      setCustomArgs('')
    }
  }

  const removeCustomCommand = async (id: string): Promise<void> => {
    if (readOnly || controlsBusy) return
    const existing = (config?.customCommands ?? [])
      .filter((item) => item.id !== id)
      .map((item) => ({ name: item.name, command: item.command, args: item.args }))
    await saveCustomCommands(existing, '已移除自定义测试命令')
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
                调试会启动真实的 Node Inspector 进程并暂停在入口等待连接，本面板不提供内置断点或单步界面；可用输出中的
                ws:// 地址连接 Chrome DevTools 或 VS Code。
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
                      onClick={() => void removeCustomCommand(item.id)}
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
                    onChange={(event) => setCustomName(event.target.value)}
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
                    onChange={(event) => setCustomCommand(event.target.value)}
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
                  onChange={(event) => setCustomArgs(event.target.value)}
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
          </details>
        </section>
      ) : null}
    </div>
  )
}
