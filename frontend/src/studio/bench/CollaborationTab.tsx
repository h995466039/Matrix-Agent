import { useEffect, useId, useLayoutEffect, useReducer, useRef, useState, type ReactNode } from 'react'
import {
  ArrowUpRight, Bot, BrainCircuit, CircleAlert, CircleCheck, CircleDashed, CircleDot, GitFork,
  ListChecks, MessageSquare, Minus, Network, Plus, RefreshCw, Scan, Search, Settings2,
  ShieldCheck, X,
} from 'lucide-react'
import { pick } from '../../i18n'
import type { ConversationProjection } from '../../types'
import { useActiveDraft, useModelCatalog, useStudio, useStudioActions } from '../store'
import { lastConversationTarget, resolveTargetSelection } from '../conversation/targetPolicy'
import type { SystemOnePreview } from '../system-one'
import { collaborationGraph, type FlowNode } from './collaborationGraph'
import { layoutFlow, maxVisibleScores } from './flowLayout'
import TargetProfileSection from './TargetProfileSection'
import './collaboration.css'

const t = (zh: string, en: string) => pick(document.documentElement.lang.startsWith('en') ? 'en' : 'zh', zh, en)

const icons = {
  main: Network, decision: BrainCircuit, dispatch: GitFork, worker: Search, plan: ListChecks,
  step: Bot, review: BrainCircuit, delivery: ShieldCheck, reply: MessageSquare,
}

// Keep the model visible in narrow branches. The full provider ID stays in the inspector.
function compactModel(label: string) {
  return label.replace(/ · [^\s]+\//, ' · ')
}

function NodeContent({ node }: { node: FlowNode }) {
  const Icon = icons[node.kind]
  const SignalIcon = node.signal?.kind === 'alert' ? CircleAlert : BrainCircuit
  const Status = node.tone === 'ok' ? CircleCheck : node.tone === 'active' ? CircleDot :
    node.tone === 'error' || node.tone === 'warn' ? CircleAlert : CircleDashed
  const scores = node.scores ?? []
  return (
    <>
      <span className="flow-icon"><Icon size={17} aria-hidden="true" /></span>
      <strong>{node.title}</strong>
      {node.status && <span className="flow-status">
        {node.tone !== 'info' && <Status size={12} aria-hidden="true" />}<span>{node.status}</span>
      </span>}
      {node.subtitle && <span className="flow-subtitle">
        {node.kind === 'main' ? compactModel(node.subtitle) : node.subtitle}
      </span>}
      {node.executor && <span className="flow-engine" title={node.executor}>
        {compactModel(node.executor)}
      </span>}
      {node.signal && (
        <span className="flow-signal" data-tone={node.signal.tone} title={node.signal.details.join('\n')}>
          <SignalIcon size={12} aria-hidden="true" />
          <span>{node.signal.label}</span>
        </span>
      )}
      {scores.length > 0 && (
        <span className="flow-scores">
          <span className="flow-score-label">
            {t('建议参与概率', 'Suggested participation')}
            {scores.length > maxVisibleScores && <span>+{scores.length - maxVisibleScores}</span>}
          </span>
          {scores.slice(0, maxVisibleScores).map(({ project, role, percent }) => (
            <span className="flow-score" key={project}>
              <b>{project}</b>
              <span className="flow-meter"><span style={{ width: percent + '%' }} /></span>
              <span>{percent}%</span>
              <span>{role}</span>
            </span>
          ))}
        </span>
      )}
    </>
  )
}

function NodeDetails({ node, nodes, onClose }: { node: FlowNode; nodes: FlowNode[]; onClose: () => void }) {
  const actions = useStudioActions()
  const view = node.view
  const upstream = nodes.filter((parent) => node.parents.includes(parent.id))
  const details = [node.subtitle, node.executor, ...(node.details ?? [])].filter(Boolean)
  return (
    <section className="flow-details" aria-label={t('节点详情', 'Node details')}>
      <header>
        <strong>{node.title}</strong>
        <span>{node.status}</span>
        <button type="button" className="icon" aria-label={t('关闭详情', 'Close details')} onClick={onClose}>
          <X size={15} aria-hidden="true" />
        </button>
      </header>
      {details.map((line, index) => <p key={index}>{line}</p>)}
      {upstream.length > 0 && <p className="flow-upstream">
        {t('上游', 'Upstream')} · {upstream.map((source) => source.kind === 'step' ? [source.title, source.subtitle].join(' · ') : source.title).join(' / ')}
      </p>}
      {view && (
        <button type="button" className="flow-view" onClick={() => actions.setConversationView(view)}>
          {view === 'plan' ? t('查看计划', 'View plan') : t('查看评审', 'Review delivery')}
          <ArrowUpRight size={13} aria-hidden="true" />
        </button>
      )}
    </section>
  )
}

function Diagram({ graph, failed, onRefresh, children }: {
  graph: ReturnType<typeof collaborationGraph>
  failed: boolean
  onRefresh: () => void
  children: ReactNode
}) {
  const actions = useStudioActions()
  const viewport = useRef<HTMLDivElement>(null)
  const selectedButton = useRef<HTMLButtonElement>(null)
  const arrow = useId()
  const [size, setSize] = useState({ width: 380, height: 640 })
  const [zoom, setZoom] = useState<number | 'fit' | null>(null)
  const [selectedId, setSelectedId] = useState<string | null>(null)
  const { nodes, label, standby } = graph
  const selected = nodes.find((node) => node.id === selectedId) ?? (standby?.id === selectedId ? standby : null)
  const layout = layoutFlow(nodes, size.width)
  const widthScale = Math.min(1, size.width / layout.width)
  const fit = Math.min(widthScale, size.height / layout.height)
  const scale = zoom === 'fit' ? fit : zoom ?? Math.max(0.8, widthScale)
  const settingsLabel = t('System One 设置', 'System One settings')

  useLayoutEffect(() => {
    const panel = viewport.current!
    const observer = new ResizeObserver(() => {
      if (panel.clientWidth) setSize({ width: panel.clientWidth, height: panel.clientHeight })
    })
    observer.observe(panel)
    return () => observer.disconnect()
  }, [])

  const frameWidth = layout.width * scale
  useLayoutEffect(() => {
    const panel = viewport.current!
    panel.scrollLeft = Math.max(0, (frameWidth - panel.clientWidth) / 2)
  }, [frameWidth])

  useLayoutEffect(() => {
    if (selectedId) selectedButton.current?.scrollIntoView({ block: 'nearest', inline: 'nearest' })
  }, [selectedId])

  function closeDetails() {
    selectedButton.current?.focus({ preventScroll: true })
    setSelectedId(null)
  }

  function card(node: FlowNode) {
    const isSelected = node === selected
    return (
      <button type="button" className="flow-node" data-node-id={node.id} data-kind={node.kind} data-tone={node.tone}
        ref={isSelected ? selectedButton : undefined} aria-pressed={isSelected}
        title={[node.title, node.subtitle, node.executor, node.status, node.signal?.label].filter(Boolean).join(' · ')}
        onClick={() => setSelectedId(isSelected ? null : node.id)}>
        <NodeContent node={node} />
      </button>
    )
  }

  return (
    <div className="bench-pane model-flow" onKeyDown={(event) => {
      if (selected && event.key === 'Escape') {
        event.stopPropagation()
        closeDetails()
      }
    }}>
      <header className="flow-toolbar">
        <div>
          <h3>{t('模型协作预览', 'Model collaboration')}</h3>
          {label && <span role="status" title={label}>{label}</span>}
        </div>
        <button type="button" className="icon" aria-label={t('缩小', 'Zoom out')} disabled={scale <= 0.4}
          onClick={() => setZoom(Math.max(0.4, scale - 0.15))}><Minus size={14} /></button>
        <button type="button" className="flow-zoom" title={t('重置缩放', 'Reset zoom')} onClick={() => setZoom(null)}>
          {Math.round(scale * 100)}%
        </button>
        <button type="button" className="icon" aria-label={t('放大', 'Zoom in')} disabled={scale >= 1.6}
          onClick={() => setZoom(Math.min(1.6, scale + 0.15))}><Plus size={14} /></button>
        <button type="button" className="icon" title={t('适应窗口', 'Fit to view')} aria-label={t('适应窗口', 'Fit to view')}
          onClick={() => { setZoom('fit'); viewport.current?.scrollTo(0, 0) }}><Scan size={15} /></button>
        <button type="button" className="icon" title={settingsLabel} aria-label={settingsLabel}
          onClick={() => actions.openSettings('system-one')}><Settings2 size={16} /></button>
      </header>
      {failed && (
        <button type="button" className="flow-warning" onClick={onRefresh}>
          <RefreshCw size={13} aria-hidden="true" />{t('预览更新失败，重试', 'Preview unavailable. Retry')}
        </button>
      )}
      <div className="flow-viewport" ref={viewport}>
        <div className="flow-frame" style={{ width: frameWidth, height: layout.height * scale }}>
          <div className="flow-canvas" role="group" aria-label={t('任务流', 'Task flow')}
            style={{ width: layout.width, height: layout.height, transform: `scale(${scale})` }}>
            <svg className="flow-links" width={layout.width} height={layout.height} aria-hidden="true">
              <defs>
                <marker id={arrow} viewBox="0 0 10 10" refX="3" refY="5" markerWidth="8" markerHeight="8"
                  markerUnits="userSpaceOnUse" orient="auto">
                  <path d="M 0 0 L 9 5 L 0 10 L 2 5 Z" fill="context-stroke" />
                </marker>
              </defs>
              {layout.edges.map(({ from, to, path }) => {
                const live = to.tone === 'active'
                const connected = selected === from || selected === to
                return (
                  <g key={from.id + '>' + to.id} data-tone={to.tone} data-highlight={connected}>
                    <path d={path} data-edge-from={from.id} data-edge-to={to.id} markerEnd={`url(#${arrow})`} />
                    {live && <path d={path} className="flow-pulse" pathLength="100" />}
                  </g>
                )
              })}
            </svg>
            {layout.boxes.map(({ node, x, y, width, height, compact }) => (
              <div className="flow-box" key={node.id} data-compact={compact} style={{ left: x, top: y, width, height }}>
                {card(node)}
              </div>
            ))}
          </div>
        </div>
        {standby && <div className="flow-standby">{card(standby)}</div>}
        {children}
      </div>
      {selected && <NodeDetails key={selected.id} node={selected} nodes={nodes} onClose={closeDetails} />}
    </div>
  )
}

interface CollaborationTabProps {
  projection: ConversationProjection | null
  conversationId: string | null
  preview: SystemOnePreview | null
  failed: boolean
  onRefresh: () => void
}

export default function CollaborationTab({ projection, conversationId, preview, failed, onRefresh }: CollaborationTabProps) {
  const targets = useStudio((state) => state.targets)
  const visible = useStudio((state) => state.page === 'conversation' && state.benchOpen)
  const watching = visible && preview?.mode === 'assist' && projection?.plan?.state === 'executing'
    && !projection.activeHoldId && projection.activeAttemptIds.length > 0
  const [, recheck] = useReducer((tick: number) => tick + 1, 0)
  useEffect(() => {
    if (!watching) return
    // Re-evaluate elapsed time locally even when no new event arrives.
    const update = () => { if (!document.hidden) recheck() }
    const timer = window.setInterval(update, 30_000)
    document.addEventListener('visibilitychange', update)
    return () => {
      window.clearInterval(timer)
      document.removeEventListener('visibilitychange', update)
    }
  }, [watching])
  const draft = useActiveDraft()
  const catalog = useModelCatalog()
  const turn = lastConversationTarget(projection)
  const { target, requestedLabel, unavailable } = resolveTargetSelection({
    targets, catalog, draft: conversationId ? null : draft, projection, isDraft: !conversationId,
  })
  const modelId = conversationId ? turn?.modelId : draft?.modelId || target?.defaultModelId
  const model = modelId && (catalog[modelId]?.name || target?.models.find((item) => item.id === modelId)?.name || modelId)
  const name = turn?.name || target?.name || requestedLabel || t('选择会话对象', 'Choose a target')
  const graph = collaborationGraph({
    projection, preview, turn, target: name, unavailable,
    model: [model !== name && model, target?.harness].filter(Boolean).join(' · '),
  })
  const scope = projection?.studio?.latestTurnId || projection?.coordinator?.goalInputId || conversationId
  return (
    <Diagram key={scope} graph={graph} failed={failed} onRefresh={onRefresh}>
      <TargetProfileSection target={target} identity={turn} />
    </Diagram>
  )
}
