import { useEffect, useState } from 'react'
import { Boxes, Compass, Inbox, LayoutDashboard, Network, PackageCheck, UsersRound, X } from 'lucide-react'
import { useDialog } from '../../hooks'
import { useLocale } from '../../LocaleContext'
import type { StationNavigation } from './StationDock'
import './command-ring.css'

interface CommandRingProps extends StationNavigation {
  onPortfolio: () => void
  deliveries: number
  running?: number
  queued?: number
}

export function CommandRing(props: CommandRingProps) {
  const { t: text } = useLocale()
  const [open, setOpen] = useState(false)
  const [active, setActive] = useState(0)
  const close = () => setOpen(false)
  const dialog = useDialog(open, close)
  const title = text('快捷指挥环', 'Command ring')
  const destinations = [
    { icon: LayoutDashboard, label: text('总览', 'Workspace'), open: props.onHome },
    { icon: Inbox, label: text('待处理', 'Inbox'), count: props.pendingDecisionsCount, open: props.onOpenDecisions },
    { icon: Boxes, label: text('任务蓝图', 'Blueprints'), open: props.onBlueprint },
    { icon: UsersRound, label: text('Agent 团队', 'Agent team'), open: props.onTeam },
    { icon: PackageCheck, label: text('交付中心', 'Deliveries'), count: props.deliveries, open: props.onDeliveries },
    { icon: Network, label: text('空间全景', 'Space map'), open: props.onPortfolio },
  ]
  useEffect(() => {
    const toggle = (event: KeyboardEvent) => {
      if (event.key.toLowerCase() !== 'j' || !event.altKey || event.ctrlKey || event.metaKey || event.isComposing || event.repeat) return
      if (!open && (document.querySelector('dialog[open], [role="dialog"], [role="alertdialog"]') ||
        document.activeElement?.matches('input, textarea, select, [contenteditable="true"]'))) return
      event.preventDefault()
      setOpen(!open)
    }
    const leave = () => setOpen(false)
    window.addEventListener('keydown', toggle)
    window.addEventListener('hashchange', leave)
    return () => {
      window.removeEventListener('keydown', toggle)
      window.removeEventListener('hashchange', leave)
    }
  }, [open])
  return <>
    <button className="desk-icon ring-trigger" aria-label={title} title={`${title} · Alt + J`} aria-keyshortcuts="Alt+J" onClick={() => setOpen(true)}>
      <Compass size={19} /><kbd>Alt J</kbd>
    </button>
    <dialog className="command-ring" ref={dialog} aria-label={title} onClick={event => {
      if (event.target === event.currentTarget) close()
    }} onKeyDown={event => {
      if (!['ArrowUp', 'ArrowDown', 'ArrowLeft', 'ArrowRight'].includes(event.key)) return
      event.preventDefault()
      const direction = event.key === 'ArrowLeft' || event.key === 'ArrowUp' ? -1 : 1
      const next = (active + direction + destinations.length) % destinations.length
      dialog.current?.querySelectorAll<HTMLButtonElement>('.ring-choice')[next]?.focus()
    }}>
      <div className="ring-surface">
        <div className="ring-scope" aria-hidden="true"><i /><i /><i /></div>
        <div className="ring-core">
          <small>MATRIX AGENT / NAV</small><strong>{destinations[active].label}</strong>
          <span>{text('运行', 'Live')} {props.running ?? '—'} · {text('排队', 'Queue')} {props.queued ?? '—'}</span>
        </div>
        {destinations.map(({ label, icon: Icon, open: navigate, count }, index) => <button className="ring-choice" key={label}
          aria-label={label} data-position={index} data-focus={active === index} onFocus={() => setActive(index)}
          onPointerEnter={event => { if (event.pointerType === 'mouse') event.currentTarget.focus() }}
          onClick={() => { dialog.current?.close(); close(); navigate() }}>
          <Icon size={21} />{label}{!!count && <b>{count}</b>}
        </button>)}
        <button className="ring-close" onClick={close} aria-label={text('关闭指挥环', 'Close command ring')}><X size={17} /></button>
        <p>{text('方向键选择 · 回车进入 · Esc 关闭', 'Arrows to select · Enter to open · Esc to close')}</p>
      </div>
    </dialog>
  </>
}
