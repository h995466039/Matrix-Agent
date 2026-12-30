import { useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react'
import { Terminal as XTerminal, type IDisposable, type ITheme } from '@xterm/xterm'
import { FitAddon } from '@xterm/addon-fit'
import '@xterm/xterm/css/xterm.css'
import { CircleStop, ClipboardPaste, Copy, Eraser, Minus, Plus, RotateCw } from 'lucide-react'
import { studioErrorText } from '../apiCore'
import { CfError, CfPill } from '../components/ui'
import { studioCodeFont } from '../theme'
import {
  agentSessionAction,
  getAgentSessionTerminal,
  type AgentSessionActionInput,
} from './agentApi'
import {
  agentStateLabel,
  isAgentActive,
  isAgentTerminal,
  type AgentSession,
  type AgentTerminalSnapshot,
} from './agentModel'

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

function readTheme(): ITheme {
  if (typeof document === 'undefined') return TERMINAL_THEMES.dark
  return document.documentElement.dataset.theme === 'light'
    ? TERMINAL_THEMES.light
    : TERMINAL_THEMES.dark
}

function clearTerminalSelection(term: XTerminal): void {
  // xterm 5.5's DOM renderer keeps the last non-empty selection when
  // clearSelection() is painted, then repaints it after a resize. A
  // zero-length public selection reports no selected text and forces the
  // renderer's cached selection model to a zero-sized rectangle.
  term.select(0, 0, 0)
}

function resetTerminal(term: XTerminal): void {
  term.reset()
  clearTerminalSelection(term)
}

function clamp(value: number, min: number, max: number): number {
  return Math.max(min, Math.min(max, value))
}

const TERMINAL_FONT_PREF = 'matrix.studio.agentTerminal.fontSize'
const TERMINAL_HISTORY_PREF = 'matrix.studio.agentTerminal.historyOpen'

function readTerminalFontSize(): number {
  if (typeof window === 'undefined') return 12
  try {
    return clamp(Number(window.localStorage.getItem(TERMINAL_FONT_PREF)) || 12, 10, 18)
  } catch {
    return 12
  }
}

function readTerminalHistoryOpen(): boolean {
  if (typeof window === 'undefined') return false
  try {
    return window.localStorage.getItem(TERMINAL_HISTORY_PREF) === '1'
  } catch {
    return false
  }
}

function writeTerminalPref(key: string, value: string): void {
  try {
    window.localStorage.setItem(key, value)
  } catch {
    // Storage may be disabled; the preference still applies for this mount.
  }
}

/** Backend `input` action caps each payload at 8 KiB UTF-8; split safely. */
function splitUtf8Chunks(text: string, maxBytes = 7600): string[] {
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

interface Props {
  session: AgentSession
  onSessionHint?: (state: string) => void
}

/**
 * Raw PTY/xterm view for an Agent session. Snapshots are read with an `after`
 * cursor and input/resize/interrupt go through `/agent-sessions/:id/actions`.
 * Output is always labelled as raw/unstructured terminal data.
 */
export default function AgentTerminal({ session, onSessionHint }: Props) {
  const sessionId = session.id
  const liveInput = ['starting', 'running', 'idle'].includes(session.state)
  const pollingActive = isAgentActive(session.state)

  const [terminalReady, setTerminalReady] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [notice, setNotice] = useState<string | null>(null)
  const [truncated, setTruncated] = useState(false)
  const [backend, setBackend] = useState('pty')
  const [dims, setDims] = useState({ cols: 0, rows: 0 })
  const [cursor, setCursor] = useState(0)
  const [fontSize, setFontSize] = useState(readTerminalFontSize)
  const [historyOpen, setHistoryOpen] = useState(readTerminalHistoryOpen)
  const [cleared, setCleared] = useState(false)
  const [hasSelection, setHasSelection] = useState(false)
  const [plainPreview, setPlainPreview] = useState('')

  const hostRef = useRef<HTMLDivElement | null>(null)
  const viewportRef = useRef<HTMLDivElement | null>(null)
  const historyRef = useRef<HTMLDetailsElement | null>(null)
  const focusHistoryRef = useRef(false)
  const termRef = useRef<XTerminal | null>(null)
  const fitRef = useRef<FitAddon | null>(null)
  const cursorRef = useRef(0)
  const pendingOutputRef = useRef('')
  const pendingResetRef = useRef(false)
  const lastResizeRef = useRef('')
  const queueRef = useRef<Promise<void>>(Promise.resolve())
  const refreshingRef = useRef(false)
  const fontSizeRef = useRef(fontSize)
  const liveRef = useRef(liveInput)
  const sessionIdRef = useRef(sessionId)
  const onSessionHintRef = useRef(onSessionHint)
  liveRef.current = liveInput
  sessionIdRef.current = sessionId
  onSessionHintRef.current = onSessionHint
  fontSizeRef.current = fontSize

  useEffect(() => {
    writeTerminalPref(TERMINAL_FONT_PREF, String(fontSize))
  }, [fontSize])

  useEffect(() => {
    writeTerminalPref(TERMINAL_HISTORY_PREF, historyOpen ? '1' : '0')
  }, [historyOpen])

  const enqueue = useCallback((task: () => Promise<void>): Promise<void> => {
    const run = queueRef.current.then(task, task)
    queueRef.current = run.catch(() => undefined)
    return run
  }, [])

  const performAction = useCallback(
    (action: AgentSessionActionInput['action'], extras: Partial<AgentSessionActionInput> = {}) => {
      const id = sessionIdRef.current
      if (!id) return Promise.resolve()
      return enqueue(async () => {
        try {
          const result = await agentSessionAction(id, { action, ...extras })
          if (result.session) onSessionHintRef.current?.(result.session.state)
          setError(null)
        } catch (caught) {
          setError(studioErrorText(caught))
        }
      })
    },
    [enqueue],
  )

  const applySnapshot = useCallback((snapshot: AgentTerminalSnapshot) => {
    // When the backend process exits, its in-memory PTY buffer is released and
    // GET /terminal returns `reset:true, output:''` for a non-zero cursor. Do
    // not blank the screen the operator is reading; keep the last real output.
    const preserveScreen = snapshot.reset && !snapshot.output && cursorRef.current > 0
    if (!preserveScreen) {
      cursorRef.current = Math.max(0, snapshot.nextCursor ?? snapshot.cursor ?? 0)
      setCursor(cursorRef.current)
    }
    setBackend(snapshot.backend || 'pty')
    if (snapshot.cols > 0 && snapshot.rows > 0) {
      setDims({ cols: snapshot.cols, rows: snapshot.rows })
    }
    if (snapshot.truncated) setTruncated(true)
    if (snapshot.reset && !preserveScreen) setCleared(false)
    if (preserveScreen) {
      setNotice('终端进程已结束或服务端缓冲已释放；已保留当前屏幕上的最后输出，可复制或展开文本快照。')
    } else if (snapshot.reset) {
      setNotice('服务端输出游标已重置，已重新同步当前终端快照。')
    } else {
      setNotice(null)
    }
    if (snapshot.state) onSessionHintRef.current?.(snapshot.state)
    if (preserveScreen) return

    const term = termRef.current
    if (term) {
      if (snapshot.reset) {
        resetTerminal(term)
        if (snapshot.output) term.write(snapshot.output)
      } else if (snapshot.output) {
        term.write(snapshot.output)
      }
    } else {
      if (snapshot.reset) {
        pendingResetRef.current = true
        pendingOutputRef.current = snapshot.output || ''
      } else if (snapshot.output) {
        pendingOutputRef.current += snapshot.output
      }
    }
    if (snapshot.output) {
      setPlainPreview((current) => {
        const next = (snapshot.reset ? snapshot.output : current + snapshot.output) || ''
        return next.length > 24000 ? next.slice(-24000) : next
      })
    }
  }, [])

  const refreshSnapshot = useCallback(async () => {
    const id = sessionIdRef.current
    if (!id || refreshingRef.current) return
    refreshingRef.current = true
    try {
      const snapshot = await getAgentSessionTerminal(id, { after: cursorRef.current })
      if (sessionIdRef.current !== id) return
      applySnapshot(snapshot)
      setError(null)
    } catch (caught) {
      if (sessionIdRef.current !== id) return
      setError(studioErrorText(caught))
    } finally {
      refreshingRef.current = false
    }
  }, [applySnapshot])

  // Reset when switching sessions.
  useEffect(() => {
    cursorRef.current = 0
    pendingOutputRef.current = ''
    pendingResetRef.current = false
    lastResizeRef.current = ''
    queueRef.current = Promise.resolve()
    refreshingRef.current = false
    setCursor(0)
    setError(null)
    setNotice(null)
    setTruncated(false)
    setDims({ cols: 0, rows: 0 })
    setPlainPreview('')
    setCleared(false)
    if (termRef.current) resetTerminal(termRef.current)
    void refreshSnapshot()
  }, [sessionId, refreshSnapshot])

  // Poll snapshots while the process is live; fetch one final snapshot on exit.
  useEffect(() => {
    let cancelled = false
    let timer: number | undefined
    const schedule = (delay: number) => {
      if (cancelled) return
      timer = window.setTimeout(() => void tick(), delay)
    }
    const tick = async () => {
      if (cancelled) return
      if (typeof document !== 'undefined' && document.hidden) {
        schedule(1200)
        return
      }
      await refreshSnapshot()
      if (cancelled) return
      if (pollingActive) {
        schedule(session.state === 'running' || session.state === 'starting' ? 500 : 1400)
      }
    }
    if (pollingActive) {
      schedule(cursorRef.current === 0 ? 20 : 400)
    } else {
      void refreshSnapshot()
    }
    return () => {
      cancelled = true
      if (timer !== undefined) window.clearTimeout(timer)
    }
  }, [sessionId, session.state, pollingActive, refreshSnapshot])

  // Mount xterm once per session view; it stays mounted behind placeholders.
  useEffect(() => {
    const host = hostRef.current
    if (!host) return
    let disposed = false
    let term: XTerminal | null = null
    let fit: FitAddon | null = null
    let dataSub: IDisposable | null = null
    let selectionSub: IDisposable | null = null
    let themeObserver: MutationObserver | null = null
    let openRaf = 0
    let fitRaf = 0

    const hasLayout = () => host.isConnected && host.clientWidth > 0 && host.clientHeight > 0

    const openTerminal = () => {
      openRaf = 0
      if (disposed || term || !hasLayout()) return
      const next = new XTerminal({
        fontFamily: studioCodeFont(),
        fontSize: fontSizeRef.current,
        lineHeight: 1.4,
        cursorBlink: false,
        scrollback: 5000,
        convertEol: false,
        allowTransparency: false,
        theme: readTheme(),
      })
      const nextFit = new FitAddon()
      next.loadAddon(nextFit)
      try {
        next.open(host)
      } catch {
        next.dispose()
        return
      }
      next.options.disableStdin = !liveRef.current
      term = next
      fit = nextFit
      termRef.current = next
      fitRef.current = nextFit
      if (pendingResetRef.current) {
        resetTerminal(next)
        pendingResetRef.current = false
      }
      if (pendingOutputRef.current) {
        next.write(pendingOutputRef.current)
        pendingOutputRef.current = ''
      }
      dataSub = next.onData((data) => {
        if (disposed || termRef.current !== next) return
        if (!liveRef.current) return
        if (data === '\x03') {
          void performAction('interrupt')
          return
        }
        for (const chunk of splitUtf8Chunks(data)) {
          void performAction('input', { data: chunk })
        }
      })
      selectionSub = next.onSelectionChange(() => {
        if (disposed || termRef.current !== next) return
        setHasSelection(next.hasSelection())
      })
      next.attachCustomKeyEventHandler((event) => {
        if (event.type !== 'keydown') return true
        const key = event.key.toLowerCase()
        if (event.ctrlKey && event.shiftKey && !event.altKey && key === 'c') {
          event.preventDefault()
          if (next.hasSelection()) void copySelection(next)
          return false
        }
        if (event.ctrlKey && event.shiftKey && !event.altKey && key === 'v') {
          event.preventDefault()
          void pasteClipboard()
          return false
        }
        return true
      })
      themeObserver = new MutationObserver(() => {
        if (disposed || termRef.current !== next) return
        next.options.theme = readTheme()
      })
      themeObserver.observe(document.documentElement, {
        attributes: true,
        attributeFilter: ['data-theme'],
      })
      setTerminalReady(true)
      fitRaf = window.requestAnimationFrame(() => {
        fitRaf = 0
        if (disposed || termRef.current !== next || !fit) return
        try {
          fit.fit()
        } catch {
          // ResizeObserver retries after layout settles.
        }
      })
    }

    const scheduleOpen = () => {
      if (disposed || term) return
      if (openRaf) window.cancelAnimationFrame(openRaf)
      openRaf = window.requestAnimationFrame(openTerminal)
    }

    const sizeObserver =
      typeof ResizeObserver !== 'undefined'
        ? new ResizeObserver(() => {
            if (!disposed && !term && hasLayout()) scheduleOpen()
          })
        : null
    sizeObserver?.observe(host)
    window.addEventListener('resize', scheduleOpen)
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
      const current = term
      term = null
      if (termRef.current === current) {
        termRef.current = null
        fitRef.current = null
      }
      if (current) {
        window.requestAnimationFrame(() => {
          try {
            current.dispose()
          } catch {
            // already disposed
          }
        })
      }
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps -- mount once; live callbacks are refs
  }, [])

  async function copySelection(term: XTerminal | null = termRef.current) {
    const selection = term?.getSelection() ?? ''
    if (!selection) return
    try {
      if (!navigator.clipboard?.writeText) throw new Error('clipboard unavailable')
      await navigator.clipboard.writeText(selection)
      setNotice('已复制选中文本。')
    } catch {
      setError('无法写入剪贴板；请检查浏览器剪贴板权限。')
    }
  }

  async function pasteClipboard() {
    if (!liveRef.current) return
    if (!navigator.clipboard?.readText) {
      setError('当前浏览器不支持读取剪贴板；请使用终端内 Ctrl+V。')
      return
    }
    try {
      const text = await navigator.clipboard.readText()
      if (!text) return
      const limited = text.length > 65536 ? text.slice(0, 65536) : text
      for (const chunk of splitUtf8Chunks(limited)) {
        void performAction('input', { data: chunk })
      }
      window.setTimeout(() => termRef.current?.focus(), 0)
    } catch {
      setError('无法读取剪贴板；请允许浏览器剪贴板权限。')
    }
  }

  useEffect(() => {
    const term = termRef.current
    if (!terminalReady || !term) return
    term.options.disableStdin = !liveInput
  }, [terminalReady, liveInput])

  useEffect(() => {
    const term = termRef.current
    if (!terminalReady || !term) return
    term.options.fontSize = fontSize
  }, [terminalReady, fontSize])

  // Fit xterm to viewport and push cols/rows changes to the PTY.
  useEffect(() => {
    const term = termRef.current
    const viewport = viewportRef.current
    if (!terminalReady || !term || !viewport) return
    let timer: number | undefined
    const fitAndSync = () => {
      const current = termRef.current
      const fit = fitRef.current
      if (!current || !fit) return
      try {
        fit.fit()
        current.refresh(0, Math.max(0, current.rows - 1))
      } catch {
        return
      }
      setDims((previous) =>
        previous.cols === current.cols && previous.rows === current.rows
          ? previous
          : { cols: current.cols, rows: current.rows },
      )
      if (!liveRef.current) return
      const cols = clamp(current.cols, 20, 500)
      const rows = clamp(current.rows, 5, 200)
      const key = `${cols}x${rows}`
      if (lastResizeRef.current === key) return
      lastResizeRef.current = key
      void performAction('resize', { cols, rows })
    }
    const schedule = () => {
      if (timer !== undefined) window.clearTimeout(timer)
      timer = window.setTimeout(fitAndSync, 140)
    }
    const observer =
      typeof ResizeObserver !== 'undefined' ? new ResizeObserver(schedule) : null
    observer?.observe(viewport)
    const raf = window.requestAnimationFrame(fitAndSync)
    return () => {
      observer?.disconnect()
      if (timer !== undefined) window.clearTimeout(timer)
      window.cancelAnimationFrame(raf)
    }
  }, [terminalReady, performAction, fontSize])

  const clearScreen = () => {
    const term = termRef.current
    if (term) clearTerminalSelection(term)
    term?.clear()
    if (term) term.refresh(0, Math.max(0, term.rows - 1))
    setNotice(null)
    setCleared(true)
    term?.focus()
  }

  const focusHistorySummary = useCallback(() => {
    const history = historyRef.current
    if (!history) return
    history.scrollIntoView({ block: 'nearest' })
    history.querySelector('summary')?.focus({ preventScroll: true })
  }, [])

  const showHistory = () => {
    if (historyOpen) {
      window.requestAnimationFrame(focusHistorySummary)
      return
    }
    focusHistoryRef.current = true
    setHistoryOpen(true)
  }

  useLayoutEffect(() => {
    if (!historyOpen || !focusHistoryRef.current) return
    focusHistoryRef.current = false
    focusHistorySummary()
  }, [focusHistorySummary, historyOpen])

  return (
    <div className="cf-terminal" aria-label="Agent 原始终端">
      <div className="cf-terminal-toolbar" role="toolbar" aria-label="终端工具栏">
        <div className="cf-row-wrap">
          <CfPill tone="warn" title="终端输出为 PTY 原始输出，没有经过结构化解析">
            PTY · 未结构化原始输出
          </CfPill>
          <CfPill tone="muted">{backend === 'pipe' ? '管道模式' : 'PTY'}</CfPill>
          <small className="cf-mono cf-muted">
            {dims.cols || session.state ? `${dims.cols || '—'}×${dims.rows || '—'}` : ''} · 游标 {cursor}
          </small>
        </div>
        <div className="cf-row-wrap">
          <button
            type="button"
            className="btn cf-btn-sm"
            onClick={() => void performAction('interrupt')}
            disabled={!liveInput || session.state !== 'running'}
            title="发送 Ctrl+C 中断当前命令"
          >
            <CircleStop size={13} aria-hidden="true" />
            中断
          </button>
          <button
            type="button"
            className="btn cf-btn-sm"
            onClick={() => void copySelection()}
            disabled={!hasSelection}
          >
            <Copy size={13} aria-hidden="true" />
            复制
          </button>
          <button
            type="button"
            className="btn cf-btn-sm"
            onClick={() => void pasteClipboard()}
            disabled={!liveInput}
          >
            <ClipboardPaste size={13} aria-hidden="true" />
            粘贴
          </button>
          <button
            type="button"
            className="btn cf-btn-sm"
            onClick={clearScreen}
            title="仅清除本地显示，不影响进程"
          >
            <Eraser size={13} aria-hidden="true" />
            清屏
          </button>
          <button
            type="button"
            className="icon"
            aria-label="缩小终端字号"
            onClick={() => setFontSize((value) => clamp(value - 1, 10, 18))}
            disabled={fontSize <= 10}
          >
            <Minus size={13} aria-hidden="true" />
          </button>
          <span className="cf-mono cf-muted" aria-live="polite">
            {fontSize}px
          </span>
          <button
            type="button"
            className="icon"
            aria-label="放大终端字号"
            onClick={() => setFontSize((value) => clamp(value + 1, 10, 18))}
            disabled={fontSize >= 18}
          >
            <Plus size={13} aria-hidden="true" />
          </button>
          <button
            type="button"
            className="btn cf-btn-sm"
            onClick={() => void refreshSnapshot()}
            title="重新读取终端快照"
          >
            <RotateCw size={13} aria-hidden="true" />
            同步
          </button>
        </div>
      </div>

      {!liveInput ? (
        <p className="cf-notice cf-notice--warn">
          {isAgentTerminal(session.state)
            ? `进程已终止${
                session.exitCode != null ? `（退出码 ${session.exitCode}）` : ''
              }，终端输入已禁用；历史输出仍可查看与复制。`
            : `会话正在${agentStateLabel(session.state)}，终端输入暂不可用；历史输出仍可查看与复制。`}
        </p>
      ) : null}
      {truncated ? (
        <p className="cf-notice cf-notice--warn">
          终端输出较多，较早内容已按会话有界缓冲截断，仅保留最近一段输出。
        </p>
      ) : null}
      {notice ? <p className="cf-notice">{notice}</p> : null}
      {cleared ? (
        <div className="cf-terminal-clear-note" role="status">
          <span>已从当前输出位置清屏，仅影响本机显示；历史仍保留在下方。</span>
          <button type="button" className="cf-link-btn" onClick={showHistory}>
            查看历史
          </button>
        </div>
      ) : null}
      <CfError message={error} />

      <div className="cf-terminal-viewport" ref={viewportRef}>
        <div className="cf-terminal-host" ref={hostRef} />
        {!terminalReady ? (
          <div className="cf-terminal-placeholder" role="status">
            正在初始化终端画布…若长时间无画面，可展开下方文本快照查看输出。
          </div>
        ) : null}
      </div>

      <details
        ref={historyRef}
        className="cf-terminal-text"
        open={historyOpen}
        onToggle={(event) => setHistoryOpen(event.currentTarget.open)}
      >
        <summary>
          {cleared ? '查看历史输出（清屏前及之后）' : '文本快照（无障碍读取 / 复制最近输出）'}
        </summary>
        <pre>{plainPreview || '暂无终端输出'}</pre>
      </details>
    </div>
  )
}
