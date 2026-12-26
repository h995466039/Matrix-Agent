import { useEffect, useRef, useState } from 'react'
import { Minus, Plus, RotateCcw, SlidersHorizontal } from 'lucide-react'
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

  useEffect(() => {
    applyChatWidth(width)
  }, [width])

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
      if (!(event.ctrlKey || event.metaKey) || event.altKey || event.shiftKey) return
      const target = event.target instanceof HTMLElement ? event.target : null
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
            <button type="button" className="conv-chat-settings-row" onClick={() => stepFont(1)}>
              <Plus size={13} aria-hidden="true" />
              <span>增大字体大小</span>
              <kbd>Ctrl+=</kbd>
            </button>
            <button type="button" className="conv-chat-settings-row" onClick={() => stepFont(-1)}>
              <Minus size={13} aria-hidden="true" />
              <span>减小字体大小</span>
              <kbd>Ctrl+-</kbd>
            </button>
            <button
              type="button"
              className="conv-chat-settings-row"
              disabled={fontScale === 'standard'}
              onClick={() => actions.setFontScale('standard')}
            >
              <RotateCcw size={13} aria-hidden="true" />
              <span>重置</span>
              <kbd>Ctrl+0</kbd>
            </button>
          </div>
          <div className="conv-chat-settings-section">
            <div className="conv-chat-settings-head">
              <span>宽度</span>
            </div>
            <div className="conv-chat-settings-widths" role="radiogroup" aria-label="对话宽度">
              {WIDTHS.map((item) => (
                <button
                  key={item.value}
                  type="button"
                  role="radio"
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
        </div>
      ) : null}
    </div>
  )
}
