import { Clipboard, Copy, Scissors, TextSelect } from 'lucide-react'
import { useEffect, useRef, useState } from 'react'
import { createPortal } from 'react-dom'
import { copyText, readClipboard } from '../desktop'
import { useLocale } from '../LocaleContext'

interface MenuState {
  x: number
  y: number
  editable: boolean
  selection: string
}

const EDITABLE = 'input, textarea, [contenteditable="true"]'

function editableTarget(target: EventTarget | null): HTMLElement | null {
  if (!(target instanceof Element)) return null
  return target.closest<HTMLElement>(EDITABLE)
}

function selectionOf(target: HTMLElement | null): string {
  if (target instanceof HTMLInputElement || target instanceof HTMLTextAreaElement) {
    const start = target.selectionStart ?? 0
    const end = target.selectionEnd ?? 0
    return start === end ? '' : target.value.slice(start, end)
  }
  return window.getSelection()?.toString() ?? ''
}

export function DesktopContextMenu() {
  const { t } = useLocale()
  const [menu, setMenu] = useState<MenuState | null>(null)
  const targetRef = useRef<HTMLElement | null>(null)
  const menuRef = useRef<HTMLDivElement>(null)

  useEffect(() => {
    const handleContextMenu = (event: MouseEvent) => {
      const target = editableTarget(event.target)
      targetRef.current = target
      const selection = selectionOf(target)
      const x = Math.min(event.clientX, window.innerWidth - 196)
      const y = Math.min(event.clientY, window.innerHeight - 190)
      setMenu({
        x: Math.max(8, x),
        y: Math.max(8, y),
        editable: Boolean(target),
        selection,
      })
    }

    const close = () => setMenu(null)
    const handlePointerDown = (event: PointerEvent) => {
      if (menuRef.current?.contains(event.target as Node)) return
      close()
    }
    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') close()
    }

    document.addEventListener('contextmenu', handleContextMenu)
    document.addEventListener('pointerdown', handlePointerDown, true)
    document.addEventListener('keydown', handleKeyDown, true)
    window.addEventListener('blur', close)
    window.addEventListener('scroll', close, true)
    return () => {
      document.removeEventListener('contextmenu', handleContextMenu)
      document.removeEventListener('pointerdown', handlePointerDown, true)
      document.removeEventListener('keydown', handleKeyDown, true)
      window.removeEventListener('blur', close)
      window.removeEventListener('scroll', close, true)
    }
  }, [])

  useEffect(() => {
    if (!menu) return
    const frame = window.requestAnimationFrame(() => {
      menuRef.current?.querySelector<HTMLButtonElement>('button:not([disabled])')?.focus()
    })
    return () => window.cancelAnimationFrame(frame)
  }, [menu])

  if (!menu) return null

  const close = () => setMenu(null)

  const runCopy = async () => {
    if (!menu.selection) return
    try {
      await copyText(menu.selection)
    } finally {
      close()
    }
  }

  const runCut = async () => {
    if (!menu.selection) return
    try {
      await copyText(menu.selection)
      document.execCommand('cut')
    } finally {
      close()
    }
  }

  const runPaste = async () => {
    try {
      const text = await readClipboard()
      if (text && !document.execCommand('insertText', false, text)) {
        const target = targetRef.current
        if (target instanceof HTMLInputElement || target instanceof HTMLTextAreaElement) {
          const start = target.selectionStart ?? target.value.length
          const end = target.selectionEnd ?? start
          target.setRangeText(text, start, end, 'end')
          target.dispatchEvent(new Event('input', { bubbles: true }))
        }
      }
    } finally {
      close()
    }
  }

  const runSelectAll = () => {
    const target = targetRef.current
    if (target instanceof HTMLInputElement || target instanceof HTMLTextAreaElement) {
      target.select()
    } else {
      document.execCommand('selectAll')
    }
    close()
  }

  return createPortal(
    <div
      ref={menuRef}
      className="app-context-menu"
      role="menu"
      aria-label={t('上下文菜单', 'Context menu')}
      style={{ left: menu.x, top: menu.y }}
    >
      <button
        type="button"
        role="menuitem"
        disabled={!menu.selection}
        onClick={() => void runCopy()}
      >
        <Copy size={13} aria-hidden="true" />
        {t('复制', 'Copy')}
        <kbd>Ctrl C</kbd>
      </button>
      <button
        type="button"
        role="menuitem"
        disabled={!menu.editable || !menu.selection}
        onClick={() => void runCut()}
      >
        <Scissors size={13} aria-hidden="true" />
        {t('剪切', 'Cut')}
        <kbd>Ctrl X</kbd>
      </button>
      <button
        type="button"
        role="menuitem"
        disabled={!menu.editable}
        onClick={() => void runPaste()}
      >
        <Clipboard size={13} aria-hidden="true" />
        {t('粘贴', 'Paste')}
        <kbd>Ctrl V</kbd>
      </button>
      <span className="app-context-menu__sep" aria-hidden="true" />
      <button type="button" role="menuitem" onClick={runSelectAll}>
        <TextSelect size={13} aria-hidden="true" />
        {t('全选', 'Select all')}
        <kbd>{t('输入框内', 'Field')}</kbd>
      </button>
    </div>,
    document.body,
  )
}
