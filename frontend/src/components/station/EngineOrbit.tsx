import { useId, useState } from 'react'
import { ArrowUpRight, ChevronLeft, ChevronRight, History, Radio, Scan } from 'lucide-react'
import { useLocale } from '../../LocaleContext'
import { formatClock } from '../../utils'
import type { CockpitEngine, CockpitRun, Harness } from '../../types'
import type { FlightFrame } from '../../state/flightRecorder'
import { plainState } from '../warroom/plainLanguage'
import './orbit.css'

interface OrbitProps {
  history?: FlightFrame[]
  engines: CockpitEngine[]
  stale?: boolean
  onOpenRun?: (run: Pick<CockpitRun, 'id' | 'attempt' | 'projectCode' | 'missionId' | 'projectId'>) => void
  onSettings: () => void
}

const colors = { PI: '#56f0ce', DSH: '#ac9aff', OPENCODE: '#71baff' }
const labels = { PI: 'PI', DSH: 'DSH', OPENCODE: 'OpenCode' }

function Instrument({ engines, selected, onSelect }: {
  engines: CockpitEngine[]
  selected?: Harness
  onSelect: (engine: Harness) => void
}) {
  const uid = useId()
  return <svg className="orbit-instrument" viewBox="0 0 380 256" aria-hidden="true">
    <defs>
      <radialGradient id={`${uid}-glow`}><stop stopColor="#49e5f8" stopOpacity=".55" /><stop offset=".42" stopColor="#167abf" stopOpacity=".35" /><stop offset="1" stopColor="#152744" stopOpacity="0" /></radialGradient>
      <radialGradient id={`${uid}-sphere`} cx="32%" cy="26%" r="78%"><stop stopColor="#f0ffff" /><stop offset=".12" stopColor="#7bfcfc" /><stop offset=".43" stopColor="#1886ac" /><stop offset=".86" stopColor="#0b254d" /><stop offset="1" stopColor="#4e99ce" /></radialGradient>
      <linearGradient id={`${uid}-beam`}><stop stopColor="#2fb9ea" stopOpacity="0" /><stop offset=".5" stopColor="#e0fcff" /><stop offset="1" stopColor="#2fb9ea" stopOpacity="0" /></linearGradient>
    </defs>
    <g transform="translate(190 128)">
      <circle r="150" fill={`url(#${uid}-glow)`} />
      <g stroke="#86bbda" fill="none" opacity=".4">
        <circle r="111" strokeDasharray="1 4.8" strokeWidth="4" />
        <circle r="99" strokeDasharray="1 24.92" strokeWidth="8" />
        <path d="M-180 0h360 M0-120v240" strokeDasharray="2 5" />
        <path d="M-130 -42v-26h24 M105 -68h24v26 M-130 42v26h24 M105 68h24v-26" />
      </g>
      <g transform="rotate(-16) scale(1 .54)" fill="none">
        {[163, 156, 141, 108, 76, 56].map(radius => <circle key={radius} r={radius} stroke="#60a4d7" opacity=".42" strokeWidth="1" />)}
        <circle r="172" pathLength="120" stroke="#8eeef9" strokeDasharray=".14 .86" strokeWidth="4" opacity=".5" />
        {engines.map((engine, index) => {
          const radius = 148 - index * 33
          const count = Math.min(48, Math.max(1, engine.maxConcurrency))
          const active = Math.min(count, Math.ceil(count * engine.running / Math.max(1, engine.maxConcurrency)))
          return <g key={engine.harness} color={colors[engine.harness]} opacity={selected && selected !== engine.harness ? .28 : 1}
            className="orbit-band" transform={`rotate(${index * 78 - 54})`} onClick={() => onSelect(engine.harness)}>
            <circle r={radius} stroke="transparent" strokeWidth="28" />
            <circle r={radius} stroke="currentColor" strokeWidth={selected === engine.harness ? 9 : 4} pathLength={count} strokeDasharray=".93 .07" opacity={engine.enabled ? .36 : .11} />
            {!!active && <circle r={radius} pathLength={count} stroke="currentColor" strokeWidth="6" strokeDasharray={`${active - .07} ${count}`} className="orbit-occupied" />}
            <g className={engine.running ? 'orbit-flight' : undefined}>
              <circle cx={radius} r="7" stroke="currentColor" strokeWidth="1.4" fill="#0c1a2d" />
              <circle cx={radius} r="3.6" fill={engine.running ? '#fff' : 'currentColor'} />
            </g>
          </g>
        })}
      </g>
      <g pointerEvents="none">
        <circle r="47" fill={`url(#${uid}-glow)`} />
        <circle r="24" fill={`url(#${uid}-sphere)`} stroke="#9be5ff" strokeWidth=".7" />
        <g stroke="#b5ffff" opacity=".58" fill="none" transform="rotate(-16)">
          <ellipse rx="24" ry="9" /><ellipse rx="24" ry="16" /><ellipse rx="10" ry="24" />
          <circle r="32" strokeDasharray="2 4" /><path d="M-40 0h80 M0 -28v56" />
        </g>
        <path d="M-103 -8h206" stroke={`url(#${uid}-beam)`} strokeWidth="1.4" />
      </g>
    </g>
  </svg>
}

export function EngineOrbit({ engines, history = [], stale, onOpenRun, onSettings }: OrbitProps) {
  const { t: text, locale } = useLocale()
  const [selected, setSelected] = useState<Harness>()
  const [archive, setArchive] = useState<FlightFrame[]>()
  const [cursor, setCursor] = useState(0)
  const frame = archive?.[cursor]
  const source = frame ?? history.at(-1)
  const readings = frame?.engines ?? engines
  const channel = readings.find(engine => engine.harness === selected)
  const focus = (harness: Harness) => setSelected(current => current === harness ? undefined : harness)
  const calls = source?.runs.filter(run => !channel || run.harness === channel.harness) ?? []
  const filtered = readings.filter(engine => !channel || engine === channel)
  const coordinators = filtered.reduce((total, engine) => total + (engine.coordinatorRunning ?? 0), 0)
  const rewind = () => {
    if (archive) return setArchive(undefined)
    setArchive(history)
    setCursor(Math.max(0, history.length - 2))
  }
  return <section className="orbit-console" aria-label={text('全局引擎轨道', 'Global engine orbit')} data-archive={!!frame}>
    <header><span><Radio size={15} />{text('全局引擎轨道', 'Global engine orbit')}</span>
      {onOpenRun && <button disabled={!history.length} onClick={rewind} aria-pressed={!!frame}>
        <History size={14} />{frame ? text('返回实时', 'Go live') : text('调度回溯', 'Rewind')}</button>}
    </header>
    <div className="orbit-screen">
      <Instrument engines={readings} selected={selected} onSelect={focus} />
      <div className="orbit-channels">{readings.map(engine => <button key={engine.harness} style={{ color: colors[engine.harness] }}
        aria-pressed={selected === engine.harness} onClick={() => focus(engine.harness)}>
        <i /><strong>{labels[engine.harness]}</strong><b>{!engine.enabled && !engine.running ? text('停用', 'Off') : `${engine.running}/${engine.maxConcurrency}`}</b>
      </button>)}</div>
    </div>
    {frame && archive && <div className="orbit-tape">
      <strong>{text('只读快照', 'Read-only')} · {formatClock(new Date(frame.at))}</strong>
      <button aria-label={text('上一帧', 'Previous frame')} disabled={cursor === 0} onClick={() => setCursor(cursor - 1)}><ChevronLeft size={16} /></button>
      <input aria-label={text('调度时间轴', 'Dispatch timeline')} type="range" min="0" max={archive.length - 1} value={cursor} disabled={archive.length < 2} onChange={event => setCursor(Number(event.target.value))} />
      <button aria-label={text('下一帧', 'Next frame')} disabled={cursor === archive.length - 1} onClick={() => setCursor(cursor + 1)}><ChevronRight size={16} /></button>
      <small>{cursor + 1} / {archive.length} · {text('本次打开以来的调度变化，仅回溯此面板', 'Changes in this session · only this panel rewinds')}</small>
    </div>}
    <footer><Scan size={15} />{stale && !frame ? text('上次记录', 'Last known') : channel ? labels[channel.harness] : text('全部引擎', 'All engines')}
      <span>{text('占用', 'Busy')} {filtered.reduce((total, engine) => total + engine.running, 0)} · {text('排队', 'Queued')} {filtered.reduce((total, engine) => total + engine.queued, 0)}</span>
      {!frame && <button onClick={onSettings}>{text('配置', 'Configure')}<ArrowUpRight size={13} /></button>}
    </footer>
    {(frame || channel || coordinators > 0) && <div className="orbit-calls">
      {coordinators > 0 && <p>{text(`协调员占用 ${coordinators} 个槽位`, `${coordinators} slots in use by coordinators`)}</p>}
      {!calls.length && !coordinators && <p>{text('没有在途回合', 'No active turns')}</p>}
      {(frame || channel) && calls.map(run => <button key={`${run.id}:${run.attempt}`} disabled={!!frame || stale} onClick={() => onOpenRun?.(run)}>
        <b>{run.projectCode}</b><code>{run.id} / {run.attempt}</code><span>{plainState(run.state, locale)}</span>
      </button>)}
    </div>}
  </section>
}
