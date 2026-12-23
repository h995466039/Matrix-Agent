import { useEffect, useMemo, useRef, useState } from 'react'
import { CornerDownLeft, LoaderCircle, OctagonX, Plus, RefreshCw, Terminal } from 'lucide-react'
import { makeScope, p2Api, type TerminalState } from '../../features/studio/p2/p2Api'
import {
  NoConversation,
  Notice,
  Pill,
  ProjectSelect,
  projectLabel,
  toolError,
  useConversationProjection,
  useFeatureFlag,
  useProjectSelection,
  useToolProjects,
  useToolToast,
} from './shared'

const SHELLS = [
  { value: 'powershell', label: 'PowerShell' },
  { value: 'cmd', label: '命令提示符 (cmd)' },
  { value: 'bash', label: 'Bash' },
]

const MAX_BUFFER_CHARS = 120_000
const MAX_BUFFER_LINES = 1500

/** Keeps the newest output only so a long-running terminal cannot grow the DOM unbounded. */
function capBuffer(text: string): string {
  let next = text
  if (next.length > MAX_BUFFER_CHARS) next = next.slice(next.length - MAX_BUFFER_CHARS)
  const lines = next.split('\n')
  if (lines.length > MAX_BUFFER_LINES) next = lines.slice(lines.length - MAX_BUFFER_LINES).join('\n')
  return next
}

function stateLabel(state: string): string {
  if (state === 'running') return '运行中'
  if (state === 'closed') return '已关闭'
  return state || '未知'
}

function stateTone(state: string): 'ok' | 'neutral' | 'warn' {
  if (state === 'running') return 'ok'
  if (state === 'closed') return 'neutral'
  return 'warn'
}

type TerminalBusy = 'create' | 'input' | 'refresh' | 'close'

export default function TerminalWorkbench({ conversationId }: { conversationId: string | null }) {
  if (!conversationId) {
    return <NoConversation detail="打开一个会话后即可使用终端。" />
  }
  return <TerminalPanel key={conversationId} conversationId={conversationId} />
}

function TerminalPanel({ conversationId }: { conversationId: string }) {
  const projection = useConversationProjection(conversationId)
  const projects = useToolProjects(projection)
  const [projectId, selectProject] = useProjectSelection(projects)
  const enabled = useFeatureFlag('terminal')
  const toast = useToolToast()

  const [shell, setShell] = useState('powershell')
  const [term, setTerm] = useState<TerminalState | null>(null)
  const [buffer, setBuffer] = useState('')
  const [trimmed, setTrimmed] = useState(false)
  const [command, setCommand] = useState('')
  const [busy, setBusy] = useState<TerminalBusy | null>(null)
  const [error, setError] = useState<string | null>(null)
  const [notice, setNotice] = useState<string | null>(null)
  const [scopeInfo, setScopeInfo] = useState<{ shell: string; project: string } | null>(null)
  const outputRef = useRef<HTMLDivElement | null>(null)

  useEffect(() => {
    const el = outputRef.current
    if (el) el.scrollTop = el.scrollHeight
  }, [buffer, term?.state])

  const lines = useMemo(() => {
    if (!buffer) return []
    const text = buffer.endsWith('\n') ? buffer.slice(0, -1) : buffer
    return text.split('\n')
  }, [buffer])

  const applyBuffer = (raw: string) => {
    const next = capBuffer(raw)
    setTrimmed(next !== raw)
    setBuffer(next)
  }

  /** Rewrites state/seq/output from the server snapshot; used after every explicit action. */
  const pullSnapshot = async (terminalId: string, ignoreError = false): Promise<void> => {
    try {
      const latest = await p2Api.getTerminal(conversationId, terminalId, 0)
      setTerm(latest)
      applyBuffer(latest.output ?? '')
    } catch (err) {
      if (!ignoreError) setError(`终端输出同步失败：${toolError(err)}`)
    }
  }

  const create = async () => {
    if (busy || !enabled) return
    if (!projectId) {
      toast.warn('没有可用项目', '请先在会话中添加项目，再新建终端。')
      return
    }
    setBusy('create')
    setError(null)
    setNotice(null)
    try {
      const created = await p2Api.createTerminal(conversationId, makeScope(conversationId, projectId), shell)
      if (term && term.state !== 'closed' && term.terminalId !== created.terminalId) {
        // Only one terminal is tracked per panel; release the previous server process.
        void p2Api
          .terminalAction(conversationId, term.terminalId, { seq: term.seq, action: 'close' })
          .catch(() => undefined)
      }
      setTerm(created)
      applyBuffer(created.output ?? '')
      setScopeInfo({ shell, project: projectLabel(projects, projectId) })
      setNotice('终端已就绪。输入命令后按 Enter 发送。')
      toast.success('终端已创建', `${created.terminalId} · ${shell}`)
    } catch (err) {
      setError(toolError(err))
      toast.error('无法创建终端', err)
    } finally {
      setBusy(null)
    }
  }

  const refresh = async () => {
    if (!term || busy) return
    setBusy('refresh')
    setError(null)
    try {
      const latest = await p2Api.getTerminal(conversationId, term.terminalId, 0)
      setTerm(latest)
      applyBuffer(latest.output ?? '')
      setNotice(latest.state === 'closed' ? '终端已关闭。' : '输出已刷新。')
    } catch (err) {
      setError(toolError(err))
      toast.error('刷新终端失败', err)
    } finally {
      setBusy(null)
    }
  }

  const send = async () => {
    if (!term || term.state === 'closed' || busy) return
    if (!command.trim()) return
    const terminalId = term.terminalId
    const data = `${command}\n`
    setBusy('input')
    setError(null)
    setNotice(null)
    try {
      const res = await p2Api.terminalAction(conversationId, terminalId, {
        seq: term.seq,
        action: 'input',
        data,
      })
      setTerm(res)
      setCommand('')
      await pullSnapshot(terminalId)
    } catch (err) {
      setError(toolError(err))
      toast.error('发送命令失败', err)
      await pullSnapshot(terminalId, true)
    } finally {
      setBusy(null)
    }
  }

  const close = async () => {
    if (!term || term.state === 'closed' || busy) return
    const terminalId = term.terminalId
    setBusy('close')
    setError(null)
    setNotice(null)
    try {
      const res = await p2Api.terminalAction(conversationId, terminalId, {
        seq: term.seq,
        action: 'close',
      })
      setTerm(res)
      await pullSnapshot(terminalId)
      setNotice('终端已关闭。可新建终端继续。')
      toast.info('终端已关闭', terminalId)
    } catch (err) {
      setError(toolError(err))
      toast.error('关闭终端失败', err)
      await pullSnapshot(terminalId, true)
    } finally {
      setBusy(null)
    }
  }

  if (!enabled) {
    return (
      <div className="mt">
        <div className="mt-empty" role="status">
          <span className="mt-empty__icon">
            <Terminal size={22} aria-hidden="true" />
          </span>
          <strong>终端不可用</strong>
          <span>当前服务未启用终端能力。</span>
        </div>
      </div>
    )
  }

  const busyNow = busy !== null
  const closed = term?.state === 'closed'

  return (
    <div className="mt" aria-label="终端工作台">
      <div className="mt-bar">
        <ProjectSelect projects={projects} value={projectId} onChange={selectProject} disabled={busyNow} />
        <label className="mt-pick" title="Shell">
          <Terminal size={14} aria-hidden="true" />
          <span className="mt-sr-only">Shell</span>
          <select
            className="mt-select"
            aria-label="Shell"
            value={shell}
            onChange={(event) => setShell(event.target.value)}
            disabled={busyNow}
          >
            {SHELLS.map((item) => (
              <option key={item.value} value={item.value}>
                {item.label}
              </option>
            ))}
          </select>
        </label>
        <span className="mt-grow" />
        <button
          type="button"
          className="mt-btn mt-primary"
          onClick={() => void create()}
          disabled={busyNow || !projectId}
          title={!projectId ? '当前会话没有关联项目' : '新建终端进程'}
        >
          {busy === 'create' ? (
            <LoaderCircle size={14} className="mt-spin" aria-hidden="true" />
          ) : (
            <Plus size={14} aria-hidden="true" />
          )}
          新建终端
        </button>
      </div>

      {error ? (
        <div className="mt-pad">
          <Notice tone="error">{error}</Notice>
        </div>
      ) : null}

      {!term ? (
        <div className="mt-scroll">
          <div className="mt-empty">
            <span className="mt-empty__icon">
              <Terminal size={22} aria-hidden="true" />
            </span>
            <strong>还没有终端</strong>
            <span>
              {projects.length === 0
                ? '当前会话没有关联项目。请先在会话中添加项目，再新建终端。'
                : '选择项目和 Shell，点击「新建终端」打开受管终端进程。'}
            </span>
            {projects.length > 0 ? (
              <button
                type="button"
                className="mt-btn mt-primary"
                onClick={() => void create()}
                disabled={busyNow}
              >
                {busy === 'create' ? (
                  <LoaderCircle size={14} className="mt-spin" aria-hidden="true" />
                ) : (
                  <Plus size={14} aria-hidden="true" />
                )}
                新建终端
              </button>
            ) : null}
          </div>
        </div>
      ) : (
        <>
          <div className="mt-term-meta">
            <Pill tone={stateTone(term.state)}>{stateLabel(term.state)}</Pill>
            <code className="mt-code" title={term.terminalId}>
              {term.terminalId}
            </code>
            <span className="mt-meta-text">seq {term.seq}</span>
            {scopeInfo ? (
              <span className="mt-meta-text">
                {scopeInfo.shell} · {scopeInfo.project}
              </span>
            ) : null}
            <span className="mt-grow" />
            <button
              type="button"
              className="mt-icon-btn"
              onClick={() => void refresh()}
              disabled={busyNow}
              aria-label="刷新终端输出"
              title="刷新输出"
            >
              <RefreshCw size={14} className={busy === 'refresh' ? 'mt-spin' : undefined} aria-hidden="true" />
            </button>
            <button
              type="button"
              className="mt-btn mt-btn-danger"
              onClick={() => void close()}
              disabled={busyNow || closed}
            >
              {busy === 'close' ? (
                <LoaderCircle size={14} className="mt-spin" aria-hidden="true" />
              ) : (
                <OctagonX size={14} aria-hidden="true" />
              )}
              关闭终端
            </button>
          </div>

          <div className="mt-term" ref={outputRef} role="log" aria-label="终端输出">
            <div className="mt-term__session">
              <span className="mt-term__prompt">PS</span>
              Matrix Studio Terminal · {scopeInfo?.shell ?? shell}
              {scopeInfo?.project ? ` · ${scopeInfo.project}` : ''}
            </div>
            {trimmed ? <div className="mt-term__trim">较早输出已截断，仅显示最近内容。</div> : null}
            {lines.length > 0 ? (
              lines.map((line, index) => (
                <div key={index} className="mt-term__line">
                  {line.length > 0 ? line : '\u00a0'}
                </div>
              ))
            ) : (
              <div className="mt-term__placeholder">
                {closed ? '（终端已关闭，没有输出）' : '（终端已就绪，输入命令后按 Enter 发送）'}
              </div>
            )}
            {!closed ? <span className="mt-caret" aria-hidden="true" /> : null}
          </div>

          {notice ? (
            <div className="mt-term__notice" role="status">
              {notice}
            </div>
          ) : null}

          <form
            className="mt-term-input"
            onSubmit={(event) => {
              event.preventDefault()
              void send()
            }}
          >
            <span className="mt-term-input__prompt" aria-hidden="true">
              ❯
            </span>
            <input
              className="mt-input mt-term-input__field"
              value={command}
              onChange={(event) => setCommand(event.target.value)}
              placeholder={closed ? '终端已关闭，请新建终端' : '输入命令，Enter 发送'}
              disabled={busyNow || closed}
              aria-label="终端命令输入"
              autoComplete="off"
              spellCheck={false}
              onKeyDown={(event) => {
                if (event.key === 'Enter' && (event.nativeEvent.isComposing || event.keyCode === 229)) {
                  event.preventDefault()
                }
              }}
            />
            <button
              type="submit"
              className="mt-btn mt-primary"
              disabled={busyNow || closed || command.trim().length === 0}
            >
              {busy === 'input' ? (
                <LoaderCircle size={14} className="mt-spin" aria-hidden="true" />
              ) : (
                <CornerDownLeft size={14} aria-hidden="true" />
              )}
              发送
            </button>
          </form>
        </>
      )}
    </div>
  )
}
