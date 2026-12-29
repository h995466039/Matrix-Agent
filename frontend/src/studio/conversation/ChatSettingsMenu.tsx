import { useEffect, useLayoutEffect, useRef, useState } from 'react'
import { Minus, Plus, RotateCcw, SlidersHorizontal } from 'lucide-react'
import { modLabel } from '../shell/utils'
import { useStudio, useStudioActions } from '../store'
import type { StudioFontScale } from '../types'

export type ChatWidth = 'comfortable' | 'wide' | 'full'

const FONT_ORDER: StudioFontScale[] = ['compact', 'standard', 'large']
const FONT_PX: Record<StudioFontScale, number> = {
  compact: 13,
  standard: 14,
  large: 16,
}
const WIDTH_KEY = 'matrix.studio.chatWidth'
const USAGE_KEY = 'matrix.studio.showUsage'
const WIDTHS: Array<{ value: ChatWidth; label: string }> = [
  { value: 'comfortable', label: '舒适' },
  { value: 'wide', label: '宽' },
  { value: 'full', label: '全宽' },
]

function readChatWidth(): ChatWidth {
  try {
    const stored = window.localStorage.getItem(WIDTH_KEY)
    if (stored === 'wide' || stored === 'full' || stored === 'comfortable') return stored
  } catch {
    // storage unavailable
  }
  return 'comfortable'
}

function applyChatWidth(width: ChatWidth): void {
  if (typeof document !== 'undefined') {
    document.documentElement.dataset.chatWidth = width
  }
  try {
    window.localStorage.setItem(WIDTH_KEY, width)
  } catch {
    // storage unavailable
  }
}

export default function ChatSettingsMenu({ className }: { className?: string }) {
  const actions = useStudioActions()
  const fontScale = useStudio((state) => state.fontScale)
  const page = useStudio((state) => state.page)
  const [open, setOpen] = useState(false)
  const [width, setWidth] = useState<ChatWidth>(readChatWidth)
  const rootRef = useRef<HTMLDivElement>(null)
  const buttonRef = useRef<HTMLButtonElement>(null)

  const [showUsage, setShowUsage] = useState(() => {
    try {
      return window.localStorage.getItem(USAGE_KEY) === '1'
    } catch {
      return false
    }
  })

  useLayoutEffect(() => {
    applyChatWidth(width)
  }, [width])

  useLayoutEffect(() => {
    document.documentElement.toggleAttribute('data-show-usage', showUsage)
    try {
      if (showUsage) window.localStorage.setItem(USAGE_KEY, '1')
      else window.localStorage.removeItem(USAGE_KEY)
    } catch {
      // The preference still applies for the current view.
    }
  }, [showUsage])

  useEffect(() => {
    if (!open) return
    const onPointerDown = (event: PointerEvent) => {
      if (!rootRef.current?.contains(event.target as Node)) setOpen(false)
    }
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key !== 'Escape') return
      event.preventDefault()
      event.stopPropagation()
      setOpen(false)
      window.requestAnimationFrame(() => buttonRef.current?.focus({ preventScroll: true }))
    }
    document.addEventListener('pointerdown', onPointerDown, true)
    document.addEventListener('keydown', onKeyDown)
    return () => {
      document.removeEventListener('pointerdown', onPointerDown, true)
      document.removeEventListener('keydown', onKeyDown)
    }
  }, [open])

  const stepFont = (delta: number) => {
    const current = FONT_ORDER.indexOf(fontScale)
    const next = FONT_ORDER[Math.max(0, Math.min(FONT_ORDER.length - 1, current + delta))]
    if (next) actions.setFontScale(next)
  }

  // Orca-style chat shortcuts: Ctrl/Cmd + =, -, 0 adjust conversation text size.
  useEffect(() => {
    if (page !== 'conversation') return
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.defaultPrevented || !(event.ctrlKey || event.metaKey) || event.altKey || event.shiftKey) return
      const target = event.target instanceof HTMLElement ? event.target : null
      if (target?.closest('#hBench') || document.querySelector('#shell[data-bench-expanded], dialog[open]')) return
      if (
        target &&
        (target.tagName === 'INPUT' ||
          target.tagName === 'TEXTAREA' ||
          target.tagName === 'SELECT' ||
          target.isContentEditable)
      ) {
        return
      }
      if (event.key === '=' || event.key === '+') {
        event.preventDefault()
        stepFont(1)
      } else if (event.key === '-') {
        event.preventDefault()
        stepFont(-1)
      } else if (event.key === '0') {
        event.preventDefault()
        actions.setFontScale('standard')
      }
    }
    window.addEventListener('keydown', onKeyDown)
    return () => window.removeEventListener('keydown', onKeyDown)
  }, [actions, fontScale, page])

  return (
    <div className={`conv-chat-settings${className ? ` ${className}` : ''}`} ref={rootRef}>
      <button
        ref={buttonRef}
        type="button"
        className="icon conv-doc-chat-settings"
        aria-label="聊天设置"
        title="聊天设置"
        aria-haspopup="dialog"
        aria-expanded={open}
        onClick={() => setOpen((value) => !value)}
      >
        <SlidersHorizontal size={15} aria-hidden="true" />
      </button>
      {open ? (
        <div className="conv-chat-settings-pop" role="dialog" aria-label="聊天设置">
          <div className="conv-chat-settings-section">
            <div className="conv-chat-settings-head">
              <span>文字大小</span>
              <small>{FONT_PX[fontScale]} px</small>
            </div>
            <button type="button" className="conv-chat-settings-row" disabled={fontScale === 'large'} onClick={() => stepFont(1)}>
              <Plus size={13} aria-hidden="true" />
              <span>增大字体大小</span>
              <kbd>{modLabel('=')}</kbd>
            </button>
            <button type="button" className="conv-chat-settings-row" disabled={fontScale === 'compact'} onClick={() => stepFont(-1)}>
              <Minus size={13} aria-hidden="true" />
              <span>减小字体大小</span>
              <kbd>{modLabel('-')}</kbd>
            </button>
            <button
              type="button"
              className="conv-chat-settings-row"
              disabled={fontScale === 'standard'}
              onClick={() => actions.setFontScale('standard')}
            >
              <RotateCcw size={13} aria-hidden="true" />
              <span>重置</span>
              <kbd>{modLabel('0')}</kbd>
            </button>
          </div>
          <div className="conv-chat-settings-section">
            <div className="conv-chat-settings-head">
              <span>宽度</span>
            </div>
            <div
              className="conv-chat-settings-widths"
              role="radiogroup"
              aria-label="对话宽度"
              onKeyDown={(event) => {
                const next = ['ArrowDown', 'ArrowRight'].includes(event.key)
                const previous = ['ArrowUp', 'ArrowLeft'].includes(event.key)
                if (!next && !previous) return
                event.preventDefault()
                const index = WIDTHS.findIndex((choice) => choice.value === width)
                const target = (index + (next ? 1 : -1) + WIDTHS.length) % WIDTHS.length
                setWidth(WIDTHS[target].value)
                event.currentTarget.querySelectorAll('button')[target]?.focus()
              }}
            >
              {WIDTHS.map((item) => (
                <button
                  key={item.value}
                  type="button"
                  role="radio"
                  tabIndex={width === item.value ? 0 : -1}
                  aria-checked={width === item.value}
                  className="conv-chat-settings-width"
                  onClick={() => setWidth(item.value)}
                >
                  <span className="conv-chat-settings-radio" aria-hidden="true" />
                  {item.label}
                </button>
              ))}
            </div>
          </div>
          <div className="conv-chat-settings-section">
            <label className="conv-chat-settings-row">
              <input type="checkbox" checked={showUsage} onChange={(event) => setShowUsage(event.target.checked)} />
              始终显示生成用量
            </label>
          </div>
        </div>
      ) : null}
    </div>
  )
}
