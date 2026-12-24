import { useCallback, useEffect, useMemo, useRef, useState, type FormEvent } from 'react'
import {
  CircleAlert,
  CircleCheck,
  LoaderCircle,
  Plug,
  RefreshCw,
  Send,
  Server,
  Square,
  Terminal,
  X,
} from 'lucide-react'
import {
  sshApi,
  sshErrorText,
  sshHostId,
  type SshHost,
  type SshSession,
  type SshSessionState,
  type SshTestResult,
} from './sshApi'
import './ssh.css'

export interface SshWorkbenchProps {
  /** Pin a host; when omitted the workbench lists hosts and lets the user choose. */
  hostId?: string
  className?: string
}

const TERMINAL_STATE: SshSessionState[] = ['exited', 'canceled', 'closed', 'failed']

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

export default function SshWorkbench({ hostId, className }: SshWorkbenchProps = {}) {
  const [hosts, setHosts] = useState<SshHost[]>([])
  const [hostsLoading, setHostsLoading] = useState(false)
  const [hostsError, setHostsError] = useState<string | null>(null)
  const [selectedHostId, setSelectedHostId] = useState('')
  const [testState, setTestState] = useState<{ busy?: boolean; result?: SshTestResult; error?: string }>({})

  const [session, setSession] = useState<SshSession | null>(null)
  const [sessionId, setSessionId] = useState<string | null>(null)
  const [output, setOutput] = useState('')
  const [input, setInput] = useState('')
  const [connecting, setConnecting] = useState(false)
  const [acting, setActing] = useState<'cancel' | 'close' | 'input' | null>(null)
  const [error, setError] = useState<string | null>(null)

  const cursorRef = useRef(0)
  const sessionIdRef = useRef<string | null>(null)
  const activeRef = useRef(false)
  const pollBusyRef = useRef(false)
  const outputRef = useRef<HTMLPreElement | null>(null)
  const requestSeq = useRef(0)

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

  useEffect(() => {
    setTestState({})
    setError(null)
  }, [selectedHost ? sshHostId(selectedHost) : ''])

  // Poll incremental output while a session is open.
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

  // Close an active remote session when the workbench unmounts.
  useEffect(
    () => () => {
      if (activeRef.current && sessionIdRef.current) {
        const id = sessionIdRef.current
        activeRef.current = false
        void sshApi.closeSession(id).catch(() => undefined)
      }
    },
    [],
  )

  useEffect(() => {
    const node = outputRef.current
    if (node) node.scrollTop = node.scrollHeight
  }, [output])

  const resetSessionView = () => {
    setSession(null)
    setSessionId(null)
    sessionIdRef.current = null
    cursorRef.current = 0
    activeRef.current = false
    setOutput('')
    setError(null)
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
      const created = await sshApi.createShell(id)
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

  return (
    <section className={`ssh-workbench mt${className ? ` ${className}` : ''}`} aria-label="SSH 远程终端工作台">
      <div className="mt-bar ssh-workbench__bar">
        <Terminal size={15} aria-hidden="true" />
        <strong className="ssh-workbench__title">远程终端</strong>
        {hostId ? (
          <span className="ssh-workbench__fixed-host">
            <Server size={13} aria-hidden="true" />
            {selectedHost ? `${selectedHost.name} · ${selectedHost.user}@${selectedHost.address}:${selectedHost.port}` : hostId}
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
          {state === 'starting' || state === 'running' ? <LoaderCircle size={12} className={state === 'starting' ? 'mt-spin' : undefined} aria-hidden="true" /> : null}
          {stateLabel(state)}
        </span>
        {selectedHost ? (
          <span className="ssh-workbench__hostmeta">
            <code>
              {selectedHost.user}@{selectedHost.address}:{selectedHost.port}
            </code>
            <span>{selectedHost.auth === 'key' ? '受控私钥' : 'SSH Agent'}</span>
            <span>
              {selectedHost.fingerprint ? `指纹 ${selectedHost.fingerprint}` : '尚未固定指纹'}
            </span>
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

      <pre className="ssh-terminal" ref={outputRef} aria-live="polite" aria-label="远程终端输出">
        {output.length > 0 ? output : emptyOutputText}
      </pre>

      <div className="ssh-workbench__limitation" role="note">
        {limitation}
        {' '}连接测试固定 <code>StrictHostKeyChecking=yes</code>、<code>BatchMode=yes</code>，需先由受控{' '}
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
          title="关闭 ssh stdin 并结束会话"
        >
          {acting === 'close' ? (
            <LoaderCircle size={14} className="mt-spin" aria-hidden="true" />
          ) : (
            <X size={14} aria-hidden="true" />
          )}
          关闭
        </button>
      </form>
    </section>
  )
}
