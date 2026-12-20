import { memo, useId } from 'react'
import { Crosshair, Users } from 'lucide-react'
import { useLocale } from '../../LocaleContext'
import type { CockpitRun } from '../../types'
import './turn-locator.css'

interface LocatorProps {
  turns: CockpitRun[]
  selected?: CockpitRun
  preview?: CockpitRun
  onPreview: (run?: CockpitRun) => void
  onSelect: (run: CockpitRun) => void
  label: (run: CockpitRun) => string
}

const Positions = memo(function Positions({ turns, selected }: Pick<LocatorProps, 'turns' | 'selected'>) {
  return turns.map(run => <i key={run.id} data-state={run.state} data-selected={run === selected} />)
})

export function TurnLocator({ turns, selected, preview, onPreview, onSelect, label }: LocatorProps) {
  const { t: text } = useLocale()
  const hintId = useId()
  const target = preview ?? selected ?? turns[0]
  const index = turns.indexOf(target)
  const pending = target !== selected
  const ratio = index / (turns.length - 1)
  const hint = text('成员带：左右键或拖动预览，回车定位，Esc 取消。', 'Member band: arrows or drag to preview, Enter to select, Esc to cancel.')
  const name = label(target)
  return <div className="turn-locator" data-state={target.state} data-preview={pending} role="group"
    aria-label={text('成员带', 'Member band')} onKeyDown={event => {
      if (event.key === 'Escape' && pending) {
        event.preventDefault()
        event.stopPropagation()
        onPreview()
      }
    }}>
    <span id={hintId} className="sr-only">{hint}</span>
    <span className="locator-index"><Users size={15} />{index + 1}<span>/{turns.length}</span></span>
    <div className="locator-track">
      <div className="locator-scale" aria-hidden="true">
        <Positions turns={turns} selected={selected} />
        <b style={{ left: `${ratio * 100}%` }} />
      </div>
      <input type="range" min={0} max={turns.length - 1} value={index} step={1}
        aria-label={text('预览在途回合', 'Preview active turn')} aria-valuetext={name} aria-describedby={hintId}
        title={hint} onChange={event => onPreview(turns[event.currentTarget.valueAsNumber])}
        onKeyDown={event => {
          if (event.key !== 'Enter' || event.nativeEvent.isComposing) return
          event.preventDefault()
          onSelect(target)
        }} />
    </div>
    <button className="locator-target" title={name} onClick={() => onSelect(target)}>
      <span>{target.agentName || target.projectCode} · {target.id} / {target.attempt}</span>
      <Crosshair size={14} />{pending ? text('定位', 'Select') : text('已选', 'Selected')}
    </button>
  </div>
}
