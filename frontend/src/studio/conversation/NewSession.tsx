import { useEffect, useMemo, useRef } from 'react'
import { LayoutGrid, Workflow } from 'lucide-react'
import type { StudioTargetKind } from '../../types'
import { useStudioActions } from '../store'
import Composer, { type ComposerHandle } from './Composer'

const MOTION_CURVE = 'cubic-bezier(.22,1,.36,1)'

const RIPPLE_PATH = 'M0 85C76 85 99 67 181 81S313 80 407 73Q449 70 512 75'

const STRANDS = Array.from({ length: 36 }, (_, index) => {
  const t = index / 35
  const y = (low: number, high: number) => Math.round(low + t * (high - low))
  const d = `M0 ${y(81, 90)} C76 ${y(81, 90)} 99 ${y(10, 132)} 181 ${y(57, 108)} S313 ${y(169, -25)} 407 ${y(92, 50)} Q449 ${y(53, 88)} 512 ${y(55, 98)}`
  const opacity = 0.33 + 0.5 * Math.pow(Math.cos(t * Math.PI), 2)
  return { d, opacity: opacity.toFixed(2) }
})

const START_ACTIONS: Array<{
  key: 'agent' | 'bot' | 'team' | 'plan'
  label: string
}> = [
  { key: 'agent', label: '选成员' },
  { key: 'bot', label: '找助手' },
  { key: 'team', label: '邀请协作' },
  { key: 'plan', label: '做计划' },
]

const GROUP_QUERY: Record<'agent' | 'bot' | 'team', string> = {
  agent: 'Agent',
  bot: 'Bot',
  team: '协作',
}

export interface NewSessionProps {
  tabKey: string
}

export default function NewSession({ tabKey }: NewSessionProps) {
  const actions = useStudioActions()
  const composerRef = useRef<ComposerHandle>(null)
  const wavesRef = useRef<SVGSVGElement>(null)

  const runStartAction = (key: 'agent' | 'bot' | 'team' | 'plan') => {
    if (key === 'plan') {
      composerRef.current?.setMode('plan')
      return
    }
    composerRef.current?.openRecipient(key as StudioTargetKind, GROUP_QUERY[key])
  }

  useEffect(() => {
    const reduceMotion =
      typeof window.matchMedia === 'function' &&
      window.matchMedia('(prefers-reduced-motion: reduce)').matches
    if (reduceMotion) return
    const paths = wavesRef.current?.querySelectorAll<SVGPathElement>('.waves path')
    if (!paths?.length) return
    const animations: Animation[] = []
    paths.forEach((path, index) => {
      if (typeof path.animate !== 'function') return
      animations.push(
        path.animate(
          [
            { strokeDasharray: '1 1', strokeDashoffset: 1 },
            { strokeDasharray: '1 1', strokeDashoffset: 0 },
          ],
          {
            duration: 1080,
            delay: 9 * Math.abs(index - 17),
            fill: 'backwards',
            easing: MOTION_CURVE,
          },
        ),
      )
    })
    return () => {
      animations.forEach((animation) => animation.cancel())
    }
  }, [])

  const waves = useMemo(
    () =>
      STRANDS.map((strand, index) => (
        <path
          key={index}
          d={strand.d}
          pathLength={1}
          opacity={strand.opacity}
        />
      )),
    [],
  )

  return (
    <section className="new-thread conv-new" aria-label="新会话">
      <div className="brand-art">
        <span aria-hidden="true">
          <svg width="43" height="43" viewBox="0 0 32 32" aria-hidden="true" fill="currentColor">
            <path d="M2 27V10l5-5h3l6 8 6-8h8v17l-5 5h-2V15l-7 9-7-9v12Z" />
          </svg>
        </span>
        <h1>从哪里开始？</h1>
        <svg
          ref={wavesRef}
          viewBox="0 0 512 156"
          preserveAspectRatio="none"
          aria-hidden="true"
          fill="none"
        >
          <defs>
            <linearGradient
              id="convBranchInk"
              gradientUnits="userSpaceOnUse"
              x1="10"
              x2="510"
            >
              <stop stopColor="var(--accent)" />
              <stop offset=".17" stopColor="var(--accent)" />
              <stop offset=".52" stopColor="var(--blue)" />
              <stop offset=".78" stopColor="var(--lilac)" />
              <stop offset="1" stopColor="var(--blue)" />
            </linearGradient>
            <filter id="convBranchHaze" x="-15%" y="-75%" width="130%" height="250%">
              <feGaussianBlur stdDeviation="17" />
            </filter>
          </defs>
          <path
            d="M46 84 C116 84 103 53 168 80 S256 135 335 72 S394 58 466 70"
            strokeWidth="32"
            opacity=".23"
            stroke="url(#convBranchInk)"
            filter="url(#convBranchHaze)"
          />
          <g className="waves" stroke="url(#convBranchInk)">
            {waves}
          </g>
          <path
            className="ripple"
            d={RIPPLE_PATH}
            pathLength={1}
            opacity=".65"
            stroke="url(#convBranchInk)"
          />
        </svg>
      </div>

      <Composer
        key={tabKey}
        ref={composerRef}
        activeTab={tabKey}
        projection={null}
        autoFocus
      />

      <div className="quick-commands start-actions">
        {START_ACTIONS.map((action) => (
          <button
            key={action.key}
            type="button"
            data-name={action.key}
            title={`/${action.key} · ${action.label}`}
            onClick={() => runStartAction(action.key)}
          >
            <code>/{action.key}</code>
            <span>{action.label}</span>
          </button>
        ))}
        <button
          type="button"
          className="flow-create"
          title="将当前目标交给 Matrix · /orchestrate"
          onClick={() => actions.openPage('orchestration')}
        >
          <Workflow size={15} aria-hidden="true" />
          AI 编排
        </button>
        <button
          type="button"
          title="管理技能和 MCP 服务器 · /skills"
          onClick={() => actions.openPage('library')}
        >
          <LayoutGrid size={15} aria-hidden="true" />
          技能库
        </button>
      </div>
    </section>
  )
}
