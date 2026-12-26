import { useCallback, useEffect, useRef, useState, type PointerEvent as ReactPointerEvent } from 'react'
import { AlertTriangle, Check, Clock, GitCompare, Link2 } from 'lucide-react'
import type { ProjectNode } from './viewUtils'
import type { Tone } from './viewUtils'

type MxTone = 'idle' | 'active' | 'warn' | 'done'
type Ink = 'blue' | 'lilac'

export interface PanoramaNode {
  node: ProjectNode
  status: {
    tone: Tone
    label: string
    detail: string
    access: 'read' | 'write' | null
  }
  ink: Ink
}

export interface PanoramaBridge {
  label: string
  status: string
  detail: string
  tone: MxTone
}

export interface PanoramaGate {
  tone: MxTone
  label: string
  detail: string
}

export interface StarPanoramaProps {
  nodes: PanoramaNode[]
  bridge: PanoramaBridge
  gate: PanoramaGate
  coordinator: { status: string; detail: string; name?: string }
  live: boolean
  /** Changes when the session or live state changes so the fork entrance replays. */
  motionKey?: string
  selectedKey: string | null
  onSelect: (nodeKey: string) => void
  onOpenTrace: () => void
}

function mxProjectTone(tone: Tone): MxTone {
  if (tone === 'active') return 'active'
  if (tone === 'ok') return 'done'
  if (tone === 'warn' || tone === 'error') return 'warn'
  return 'idle'
}

function MxState({ tone, label }: { tone: Tone; label: string }) {
  const mapped = mxProjectTone(tone)
  const Icon = mapped === 'done' ? Check : mapped === 'warn' ? AlertTriangle : Clock
  return (
    <span className="mx-state">
      <Icon size={14} aria-hidden="true" />
      {label}
    </span>
  )
}

function hemispherePoint(value: number): string {
  return (120 + 83 * value).toFixed(1)
}

/** Project a tilted point cloud onto a hemisphere. The dense rim defines the silhouette. */
function buildHemisphere(): string[] {
  const layers: string[][] = [[], [], []]
  for (let line = -20; line <= 20; line++) {
    const y = Math.sin((line * Math.PI) / 44)
    const radius = Math.sqrt(1 - y * y)
    const count = Math.round(72 * radius)
    for (let i = 0; i <= count; i++) {
      const phi = Math.PI * (i / count + line * 0.004)
      const x = Math.cos(phi) * radius
      const z = Math.sin(phi) * radius
      const depth = Math.abs(z)
      const band = depth < 0.32 ? 2 : depth < 0.75 ? 1 : 0
      layers[band].push(`M${hemispherePoint(x)} ${hemispherePoint(0.94 * y + z * 0.34)}h.01`)
    }
  }
  return layers.map((dots) => dots.join(''))
}

const HEMISPHERE = buildHemisphere()
const MATRIX_MARK = 'M2 27V10l5-5h3l6 8 6-8h8v17l-5 5h-2V15l-7 9-7-9v12Z'

function MatrixMedal() {
  return (
    <svg className="mx-medal" viewBox="0 0 240 240" aria-hidden="true" fill="none">
      <defs>
        <radialGradient id="mx-core" cx=".45" cy=".46" r=".56">
          <stop stopColor="#bcfc5a" stopOpacity=".22" />
          <stop offset=".48" stopColor="#7ceb43" stopOpacity=".035" />
          <stop offset=".77" stopColor="#95e740" stopOpacity=".1" />
          <stop offset=".92" stopColor="#b1fc5c" stopOpacity=".32" />
          <stop offset="1" stopColor="#baff67" stopOpacity=".04" />
        </radialGradient>
        <linearGradient id="mx-mark" x2="1" y2="1">
          <stop offset="0" stopColor="#f8ffdc" />
          <stop offset=".5" stopColor="#d1ff7e" />
          <stop offset="1" stopColor="#98ed39" />
        </linearGradient>
        <linearGradient id="mx-markSide" x2="1" y2="0">
          <stop offset="0" stopColor="#7fbb30" />
          <stop offset=".5" stopColor="#3a7412" />
          <stop offset="1" stopColor="#72b635" />
        </linearGradient>
      </defs>
      <g stroke="currentColor">
        <ellipse cx="120" cy="120" rx="119" ry="52" transform="rotate(28 120 120)" opacity=".32" strokeDasharray="1 3" />
        <ellipse cx="120" cy="120" rx="116" ry="66" transform="rotate(-40 120 120)" opacity=".42" strokeWidth=".7" />
        <circle cx="120" cy="120" r="96" opacity=".34" strokeDasharray="1 6" strokeWidth="2" />
        <circle cx="120" cy="120" r="84" fill="url(#mx-core)" strokeOpacity=".44" />
        <g transform="rotate(-24 120 120)" strokeLinecap="round">
          {HEMISPHERE.map((d, index) => (
            <path key={index} d={d} strokeWidth={1.5 + index * 0.23} opacity={0.3 + index * 0.21} />
          ))}
        </g>
        <g className="mx-orbit">
          <ellipse cx="120" cy="120" rx="124" ry="44" transform="rotate(-19 120 120)" strokeOpacity=".6" strokeWidth=".8" />
          <circle cx="222" cy="62" r="3.3" fill="currentColor" />
          <circle cx="18" cy="178" r="2.4" fill="currentColor" />
        </g>
      </g>
      <g className="mx-mark" transform="translate(72 68) scale(3)">
        <path d={MATRIX_MARK} transform="translate(0 2.3)" fill="url(#mx-markSide)" />
        <path d={MATRIX_MARK} fill="url(#mx-mark)" stroke="#eeffc3" strokeWidth=".32" />
        <path d="M2 10 7 5v10L2 27Zm14 3 6-8 1 10-7 9Z" fill="#fff" opacity=".38" />
        <path d="M16 13 10 5 9 15l7 9ZM23 15l7-10v17l-5 5h-2Z" fill="#5fbc15" opacity=".2" />
      </g>
    </svg>
  )
}

const PLATFORM_INKS: Record<'ORDERS' | 'PAY' | 'checks', [string, string, string, string, string]> = {
  ORDERS: ['#c3f6ff', '#68caff', '#2381fc', '#183976', '#0e233c'],
  PAY: ['#f4e2ff', '#cfa5ff', '#994fff', '#623394', '#2b1d48'],
  checks: ['#e8fcff', '#a0bfd6', '#6286a7', '#36506d', '#182b3f'],
}

function PlatformGradients({ idKey, vertical = true }: { idKey: 'ORDERS' | 'PAY' | 'checks'; vertical?: boolean }) {
  const [ice, edge, face, side, base] = PLATFORM_INKS[idKey]
  const axis = vertical ? { x2: '1', y2: '1' } : { x2: '1', y2: '0' }
  return (
    <defs>
      <linearGradient id={`mx-${idKey}base`} x2="1" y2="0">
        <stop offset="0" stopColor={side} />
        <stop offset=".33" stopColor={base} />
        <stop offset=".66" stopColor={side} />
        <stop offset="1" stopColor={base} />
      </linearGradient>
      <linearGradient id={`mx-${idKey}floor`} {...axis}>
        <stop offset="0" stopColor={side} />
        <stop offset=".5" stopColor={base} />
        <stop offset="1" stopColor={side} />
      </linearGradient>
      <linearGradient id={`mx-${idKey}rim`} x2="1" y2="0">
        <stop offset="0" stopColor={face} />
        <stop offset=".25" stopColor={ice} />
        <stop offset=".5" stopColor={face} />
        <stop offset=".75" stopColor={edge} />
        <stop offset="1" stopColor={ice} />
      </linearGradient>
      <linearGradient id={`mx-${idKey}top`} {...axis}>
        <stop offset="0" stopColor={ice} />
        <stop offset=".5" stopColor={edge} />
        <stop offset="1" stopColor={face} />
      </linearGradient>
      <linearGradient id={`mx-${idKey}front`} {...axis}>
        <stop offset="0" stopColor={edge} />
        <stop offset=".5" stopColor={face} />
        <stop offset="1" stopColor={side} />
      </linearGradient>
      <linearGradient id={`mx-${idKey}side`} {...axis}>
        <stop offset="0" stopColor={face} />
        <stop offset=".5" stopColor={side} />
        <stop offset="1" stopColor={base} />
      </linearGradient>
    </defs>
  )
}

function ParcelArt({ idKey }: { idKey: 'ORDERS' | 'PAY' }) {
  const [, edge, , , base] = PLATFORM_INKS[idKey]
  const [ice] = PLATFORM_INKS[idKey]
  const url = (name: string) => `url(#mx-${idKey}${name})`
  return (
    <g stroke={ice} strokeWidth=".85">
      <path d="M46 36 88 14l42 22-42 22Z" fill={url('top')} />
      <path d="M46 36v49l42 22V58Z" fill={url('front')} />
      <path d="M88 58v49l42-22V36Z" fill={url('side')} />
      <path d="m62 28 10-5 42 22v18l-10 5V50Z" fill={base} stroke="none" opacity=".8" />
      <path d="M51 77l17 9v6l-17-9Z" fill={ice} stroke="none" />
      <path d="M97 91l24-13" stroke={edge} strokeWidth="4" strokeDasharray="1 2 2 2" />
      <path d="M46 36 88 58l42-22" strokeWidth="2" />
      <path d="m44 67-12 6 56 29 56-29-12-6" strokeOpacity=".68" strokeDasharray="3 3" />
      <path d="M41 36h12m-6-6v12m76-6h15m-7-7v14" strokeWidth="1.5" />
    </g>
  )
}

function PaymentArt({ idKey }: { idKey: 'ORDERS' | 'PAY' }) {
  const [ice, edge, , , base] = PLATFORM_INKS[idKey]
  const url = (name: string) => `url(#mx-${idKey}${name})`
  return (
    <>
      {[18, 7].map((y) => (
        <g key={y} transform={`translate(0 ${y})`}>
          <path d="m42 57 54-28 38 20v21L80 98 42 78Z" fill={url('side')} stroke={edge} />
          <path d="m42 57 54-28 38 20v13L80 90 42 70Z" fill={url('front')} stroke={ice} />
        </g>
      ))}
      <path
        d="M38 46 97 16q3-1 6 0l35 18q5 3 5 7v20q0 3-5 6L82 96q-5 2-10 0L38 78q-4-2-4-6V53q0-5 4-7Z"
        fill={url('side')}
        stroke={edge}
      />
      <path
        d="M38 46 97 16q3-1 6 0l35 18q9 5 0 10L82 73q-5 2-10 0L38 55q-8-5 0-9Z"
        fill={url('top')}
        stroke={ice}
        strokeWidth="1.5"
      />
      <path d="m83 31 10-5 43 19-10 5Z" fill={base} opacity=".75" />
      <path d="M51 49 65 42 78 49 64 56Z" fill={ice} stroke={edge} />
      <path d="m77 64 16-8m4-2 9-5" stroke={edge} strokeWidth="2" />
      <path d="m39 62 31 16m14 6 53-28" stroke={edge} strokeWidth="1.6" />
      <path d="m91 85 16-8m3-1 10-5m-79-2 12 6" stroke={ice} strokeDasharray="2 2" strokeWidth="3" />
    </>
  )
}

function GateArt({ tone, idKey }: { tone: MxTone; idKey: 'ORDERS' | 'PAY' | 'checks' }) {
  const [ice, edge] = PLATFORM_INKS[idKey]
  const symbol = {
    idle: 'M75 33h26m-26 30h26m-23-30v6l20 18v6m0-30v6L78 57v6',
    active: 'M68 48h11l6-13 6 26 6-13h10',
    done: 'm71 49 11 11 22-25',
    warn: 'M88 32v21m0 10v.1',
  }[tone]
  const url = (name: string) => `url(#mx-${idKey}${name})`
  return (
    <g strokeWidth="1.8">
      <ellipse cx="88" cy="91" rx="37" ry="16" stroke="currentColor" strokeDasharray="3 5" />
      <ellipse cx="88" cy="91" rx="29" ry="12" stroke="currentColor" opacity=".6" />
      <path d="M54 31 94 12l34 17v18q0 30-34 49l-8 2-6-10Z" fill={url('front')} stroke={edge} />
      <path d="M53 30 88 13l35 17v17q0 30-35 51-35-21-35-51Z" fill={url('base')} stroke={ice} />
      <path
        d="M60 34 88 20l28 14v13q0 24-28 42-28-18-28-42Z"
        fill="currentColor"
        fillOpacity=".12"
        stroke="currentColor"
      />
      <path d="M60 34 88 20v69q-28-18-28-42Z" fill="currentColor" opacity=".16" />
      <path d={symbol} fill="none" stroke="currentColor" strokeWidth="4.5" strokeLinecap="round" />
    </g>
  )
}

function Platform({
  idKey,
  kind,
  gateTone,
}: {
  idKey: 'ORDERS' | 'PAY' | 'checks'
  kind: 'parcel' | 'payment' | 'gate'
  gateTone?: MxTone
}) {
  const [, edge, , side] = PLATFORM_INKS[idKey]
  const [ice, , face] = PLATFORM_INKS[idKey]
  const plate = 'M13 89 82 54Q88 51 94 54L163 89Q169 92 163 96L94 131Q88 134 82 131L13 96Q7 92 13 89Z'
  return (
    <svg aria-hidden="true" viewBox="0 0 176 160" className="mx-platform" fill="none" strokeLinejoin="round">
      <PlatformGradients idKey={idKey} />
      <path d={plate} transform="translate(0 22)" stroke={edge} strokeOpacity=".22" strokeDasharray="3 3" />
      <path d="M10 92v16q0 2 4 4l68 35q6 3 12 0l68-35q4-2 4-4V92Z" fill={`url(#mx-${idKey}base)`} stroke={side} />
      {[14, 8].map((offset, index) => (
        <path
          key={offset}
          d="M10 92q0 2 4 4l68 35q6 3 12 0l68-35q4-2 4-4"
          transform={`translate(0 ${offset})`}
          stroke={`url(#mx-${idKey}rim)`}
          strokeWidth={index ? 2 : 1}
          opacity={index ? 1 : 0.55}
        />
      ))}
      <path d={plate} fill={`url(#mx-${idKey}floor)`} stroke={`url(#mx-${idKey}rim)`} strokeWidth="1.6" />
      <path d={plate} transform="translate(16 17) scale(.82)" stroke={edge} strokeOpacity=".38" />
      <path
        d="m26 96 59 30q3 1.5 6 0l59-30m-128-7 58-30m76 30L98 59"
        stroke={edge}
        strokeWidth="2"
        strokeDasharray="1 5"
        opacity=".68"
      />
      <path d="M51 118l17 8m54-6 20-10" stroke={ice} strokeWidth="2.2" />
      <path d="M132 112l11-6m-91 7 6 3" stroke={edge} strokeWidth="2" strokeDasharray="2 2" />
      <ellipse cx="88" cy="92" rx="43" ry="19" fill={face} opacity=".28" />
      <g className="mx-cargo">
        {kind === 'parcel' ? <ParcelArt idKey={idKey === 'checks' ? 'ORDERS' : idKey} /> : null}
        {kind === 'payment' ? <PaymentArt idKey={idKey === 'checks' ? 'PAY' : idKey} /> : null}
        {kind === 'gate' ? <GateArt tone={gateTone ?? 'idle'} idKey={idKey} /> : null}
      </g>
    </svg>
  )
}

function Filaments({
  top,
  output,
  tone,
  idKey,
}: {
  top: boolean
  output: boolean
  tone: MxTone
  idKey: 'ORDERS' | 'PAY'
}) {
  const strand = (offset: number) =>
    output
      ? `M729 105 C796 ${105 + offset} 761 ${208 - offset} 870 210`
      : `M141 210 C268 ${210 + offset} 258 ${105 - offset * 1.42} 425 105`
  const count = output ? 7 : 15
  const center = output ? 3 : 7
  return (
    <g
      className={`mx-trace mx-${idKey} ${output ? 'mx-return' : 'mx-send'}`}
      data-tone={tone}
      transform={top ? undefined : 'translate(0 420) scale(1 -1)'}
    >
      <path className="mx-haze" d={strand(0)} />
      {Array.from({ length: count }, (_, index) => {
        const offset = (index - center) * 5.7
        return <path key={index} d={strand(offset)} opacity={Math.abs(offset) > 25 ? 0.25 : 0.48} />
      })}
      <path className="mx-spine" d={strand(0)} pathLength={100} />
      {tone === 'active'
        ? [-20, 0, 20].map((offset, index) => (
            <path
              key={offset}
              className="mx-pulse"
              d={strand(offset)}
              pathLength={100}
              style={{ animationDelay: `-${index * 0.8 + 0.5}s` }}
            />
          ))
        : null}
    </g>
  )
}

function Tracks({ nodes, gate }: { nodes: PanoramaNode[]; gate: PanoramaGate }) {
  const first = nodes[0]
  const second = nodes[1]
  return (
    <svg className="mx-circuit" aria-hidden="true" viewBox="0 0 1000 420" preserveAspectRatio="none" fill="none">
      {first ? <Filaments top idKey="ORDERS" tone={mxProjectTone(first.status.tone)} output={false} /> : null}
      {second ? <Filaments top={false} idKey="PAY" tone={mxProjectTone(second.status.tone)} output={false} /> : null}
      {first ? <Filaments top idKey="ORDERS" tone={gate.tone} output /> : null}
      {second ? <Filaments top={false} idKey="PAY" tone={gate.tone} output /> : null}
    </svg>
  )
}

function prefersReducedMotion(): boolean {
  if (typeof window === 'undefined' || typeof document === 'undefined') return true
  if (document.documentElement.hasAttribute('data-reduce-motion')) return true
  try {
    if (window.localStorage.getItem('matrix.studio.reducedMotion') === '1') return true
  } catch {
    // storage unavailable
  }
  return (
    typeof window.matchMedia === 'function' &&
    window.matchMedia('(prefers-reduced-motion: reduce)').matches
  )
}

function runPanoramaAnimation(
  element: Element | null,
  frames: Keyframe[],
  duration: number,
  delay: number,
): Animation | null {
  if (!element || typeof (element as HTMLElement).animate !== 'function') return null
  try {
    if (typeof element.getAnimations === 'function') {
      for (const running of element.getAnimations()) {
        if (running.id === 'mx-fork') running.cancel()
      }
    }
    return element.animate(frames, {
      id: 'mx-fork',
      duration,
      delay,
      fill: 'backwards',
      easing: 'cubic-bezier(.22,1,.36,1)',
    })
  } catch {
    return null
  }
}

function animatePanorama(root: HTMLElement | null): Animation[] {
  if (!root || prefersReducedMotion()) return []
  const stage = root.querySelector<HTMLElement>('.mx-space')
  if (!stage || typeof stage.animate !== 'function') return []
  if (typeof stage.getAnimations === 'function') {
    for (const animation of stage.getAnimations({ subtree: true })) {
      if (animation.id === 'mx-fork') animation.cancel()
    }
  }
  const animations: Animation[] = []
  const run = (
    element: Element | null,
    frames: Keyframe[],
    duration: number,
    delay: number,
  ) => {
    const animation = runPanoramaAnimation(element, frames, duration, delay)
    if (animation) animations.push(animation)
  }
  stage.querySelectorAll('.mx-repo,.mx-gate,.mx-bridge').forEach((node, index) => {
    run(node, [{ opacity: 0.3, translate: '0 8px' }, { opacity: 1, translate: '0 0' }], 460, 50 + index * 55)
  })
  stage.querySelectorAll('.mx-spine').forEach((path, index) => {
    run(path, [{ strokeDasharray: '100 100', strokeDashoffset: 100 }, { strokeDasharray: '100 100', strokeDashoffset: 0 }], 580, index * 60)
  })
  const transfer = stage.querySelector<HTMLElement>('.mx-transfer[data-tone="done"]')
  const signal = transfer?.querySelector<HTMLElement>('.mx-signal')
  if (signal) {
    const distance = Math.max(0, transfer?.clientHeight ?? 0)
    run(
      signal,
      [
        { transform: 'translateY(0px)', opacity: 0 },
        { opacity: 1, offset: 0.15 },
        { opacity: 1, offset: 0.8 },
        { transform: `translateY(${distance}px)`, opacity: 0 },
      ],
      1200,
      320,
    )
  }
  return animations
}

export default function StarPanorama({
  nodes,
  bridge,
  gate,
  coordinator,
  live,
  motionKey,
  selectedKey,
  onSelect,
  onOpenTrace,
}: StarPanoramaProps) {
  const rootRef = useRef<HTMLElement>(null)
  const viewportRef = useRef<HTMLDivElement>(null)
  const dragRef = useRef<{ x: number; y: number; left: number; top: number } | null>(null)
  const [zoom, setZoom] = useState(1)

  useEffect(() => {
    const animations = animatePanorama(rootRef.current)
    return () => {
      for (const animation of animations) animation.cancel()
    }
  }, [motionKey, live])

  const primary = nodes.slice(0, 2)
  const extra = nodes.slice(2)
  const positions = primary.length <= 1 ? [36] : [25, 75]

  const changeZoom = useCallback(
    (next: number) => {
      const viewport = viewportRef.current
      const clamped = Math.min(2, Math.max(1, next))
      setZoom((current) => {
        if (clamped === current) return current
        if (viewport) {
          const ratio = clamped / current
          const centerX = viewport.scrollLeft + viewport.clientWidth / 2
          const centerY = viewport.scrollTop + viewport.clientHeight / 2
          window.requestAnimationFrame(() => {
            viewport.scrollLeft = centerX * ratio - viewport.clientWidth / 2
            viewport.scrollTop = centerY * ratio - viewport.clientHeight / 2
          })
        }
        return clamped
      })
    },
    [],
  )

  const onPointerDown = (event: ReactPointerEvent<HTMLDivElement>) => {
    if (zoom <= 1 || event.pointerType !== 'mouse' || event.button !== 0) return
    const viewport = viewportRef.current
    if (!viewport || (event.target as HTMLElement).closest('button')) return
    viewport.setPointerCapture(event.pointerId)
    dragRef.current = {
      x: event.clientX,
      y: event.clientY,
      left: viewport.scrollLeft,
      top: viewport.scrollTop,
    }
  }
  const onPointerMove = (event: ReactPointerEvent<HTMLDivElement>) => {
    const drag = dragRef.current
    const viewport = viewportRef.current
    if (!drag || !viewport) return
    viewport.scrollLeft = drag.left - (event.clientX - drag.x)
    viewport.scrollTop = drag.top - (event.clientY - drag.y)
  }
  const onPointerEnd = (event: ReactPointerEvent<HTMLDivElement>) => {
    const viewport = viewportRef.current
    if (viewport?.hasPointerCapture(event.pointerId)) viewport.releasePointerCapture(event.pointerId)
    dragRef.current = null
  }

  return (
    <section
      ref={rootRef}
      className="mx-fork ev-star-panorama"
      role="group"
      aria-label="跨项目协作星图：协调员、项目成员与交付门禁"
      data-live={live ? 'true' : 'false'}
      data-zoomed={zoom > 1 ? 'true' : undefined}
    >
      <div
        className="mx-window"
        ref={viewportRef}
        onPointerDown={onPointerDown}
        onPointerMove={onPointerMove}
        onPointerUp={onPointerEnd}
        onPointerCancel={onPointerEnd}
        onLostPointerCapture={() => {
          dragRef.current = null
        }}
      >
        <div className="mx-space" style={{ transform: `scale(${zoom})` }}>
          <Tracks nodes={primary} gate={gate} />

          {primary.map((entry, index) => (
            <span
              key={`port-${entry.node.key}`}
              className={`mx-port ev-ink--${entry.ink}`}
              style={{ top: `${positions[index]}%` }}
              aria-hidden="true"
            />
          ))}

          <button
            type="button"
            className="mx-button mx-end mx-lead"
            aria-pressed={selectedKey === 'lead'}
            onClick={() => onSelect('lead')}
            title={`查看协调员 ${coordinator.name || 'Matrix'} 详情`}
          >
            <MatrixMedal />
            <span className="mx-label">
              <b>
                协调员 <span>{coordinator.name || 'Matrix'}</span>
              </b>
              <small>{coordinator.status}</small>
            </span>
          </button>

          <span className="mx-transfer" data-tone={bridge.tone} aria-hidden="true">
            <span className="mx-signal" />
          </span>

          {primary.map((entry, index) => {
            const { node, status, ink } = entry
            const idKey = ink === 'blue' ? 'ORDERS' : 'PAY'
            const access = status.access === 'write' ? '限定写入' : status.access === 'read' ? '只读' : '未授权'
            const label = `${node.projectCode} ${node.projectName}，${node.displayName} · ${node.roleLabel}，${access}，${status.label}，${status.detail}`
            return (
              <button
                key={node.key}
                type="button"
                className="mx-button mx-repo"
                data-ink={ink}
                data-tone={mxProjectTone(status.tone)}
                style={{ top: `${positions[index]}%` }}
                aria-pressed={selectedKey === `project:${node.projectId}`}
                aria-label={label}
                title={label}
                onClick={() => onSelect(`project:${node.projectId}`)}
              >
                <Platform idKey={idKey} kind={status.access === 'write' || index === 0 ? 'parcel' : 'payment'} />
                <span className="mx-info">
                  <span className="mx-project">
                    <b>{node.projectCode}</b>
                    {node.projectName}
                  </span>
                  <span className="mx-person">
                    {node.displayName} · {node.roleLabel}
                    <small>{access}</small>
                  </span>
                  <MxState tone={status.tone} label={status.label} />
                  <span className="mx-detail">{status.detail}</span>
                </span>
              </button>
            )
          })}

          <button
            type="button"
            className="mx-button mx-bridge"
            data-tone={bridge.tone}
            aria-pressed={selectedKey === 'contract'}
            aria-label={`${bridge.label} · ${bridge.status}`}
            title={bridge.detail || bridge.label}
            onClick={() => onSelect('contract')}
          >
            <span className="mx-file">
              {bridge.tone === 'warn' ? <AlertTriangle size={18} /> : bridge.label.includes('契约') ? <GitCompare size={18} /> : <Link2 size={18} />}
            </span>
            <b>{bridge.label}</b>
            <span className="mx-state">
              <Check size={14} aria-hidden="true" />
              {bridge.status}
            </span>
          </button>

          <button
            type="button"
            className="mx-button mx-end mx-gate"
            data-tone={gate.tone}
            aria-pressed={selectedKey === 'gate'}
            aria-label={`交付门禁，${gate.label}，${gate.detail}`}
            title={gate.detail}
            onClick={() => onSelect('gate')}
          >
            <Platform idKey="checks" kind="gate" gateTone={gate.tone} />
            <span className="mx-label">
              <b>交付门禁</b>
              <small>{gate.label}</small>
            </span>
          </button>

          {extra.length > 0 ? (
            <div className="ev-star-extra">
              {extra.map((entry) => (
                <button
                  key={entry.node.key}
                  type="button"
                  className={`ev-star-extra-chip ev-ink--${entry.ink}`}
                  aria-pressed={selectedKey === `project:${entry.node.projectId}`}
                  onClick={() => onSelect(`project:${entry.node.projectId}`)}
                  title={`${entry.node.projectCode} · ${entry.node.projectName}`}
                >
                  <b>{entry.node.projectCode}</b>
                  <span>{entry.status.label}</span>
                </button>
              ))}
            </div>
          ) : null}
        </div>
      </div>

      <div className="mx-tools" role="group" aria-label="缩放星图">
        <button
          type="button"
          data-scale="-1"
          title="缩小"
          aria-label="缩小星图"
          disabled={zoom <= 1}
          onClick={() => changeZoom(zoom - 0.25)}
        >
          −
        </button>
        <button type="button" data-scale="0" title="恢复全图" aria-label="恢复全图" onClick={() => changeZoom(1)}>
          {Math.round(zoom * 100)}%
        </button>
        <button
          type="button"
          data-scale="1"
          title="放大"
          aria-label="放大星图"
          disabled={zoom >= 2}
          onClick={() => changeZoom(zoom + 0.25)}
        >
          +
        </button>
      </div>
      {onOpenTrace ? (
        <button type="button" className="ev-star-trace-link" onClick={onOpenTrace} title="在右侧工作台查看执行轨迹">
          <GitCompare size={13} aria-hidden="true" />
          执行轨迹
        </button>
      ) : null}
    </section>
  )
}
