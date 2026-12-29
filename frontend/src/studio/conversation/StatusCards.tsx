import { useEffect, useId, useRef, useState } from 'react'
import type { ReactNode } from 'react'
import {
  AlertTriangle,
  ChevronDown,
  ClipboardList,
  History,
  LocateFixed,
  PackageCheck,
  PauseCircle,
  Plus,
  RefreshCw,
  RotateCw,
  ShieldAlert,
  ShieldCheck,
  Workflow,
} from 'lucide-react'
import type { LucideIcon } from 'lucide-react'
import type { ConversationProjection } from '../../types'
import { prefersReducedMotion } from '../shell/motion'
import { useStudioActions } from '../store'
import { formatDateTime, firstLine, isReplayProjection } from './helpers'
import {
  COLLAPSED_CARD_LIMIT,
  findLocateItem,
  hiddenCardCount,
  selectVisibleCards,
  shouldCollapseCards,
} from './statusCardsModel'
import { useReplayControls } from './useReplayControls'
import './statusCards.css'

const LOCATE_FLASH_MS = 1600

export interface StatusCardsProps {
  projection: ConversationProjection
  tabKey: string
}

interface CardSpec {
  key: string
  tone: 'warn' | 'info' | 'ok'
  icon: LucideIcon
  title: string
  detail: ReactNode
  actions: ReactNode
}

export default function StatusCards({ projection, tabKey }: StatusCardsProps) {
  const actions = useStudioActions()
  const replayControls = useReplayControls(tabKey)
  const replayBusy = replayControls.busy !== null
  const listId = useId()
  const flashTimers = useRef<Map<Element, number>>(new Map())
  const scopeKey = `${projection.conversation.id}::${tabKey}`
  const [expandState, setExpandState] = useState<{ scopeKey: string; expanded: boolean }>(() => ({
    scopeKey,
    expanded: false,
  }))

  useEffect(() => {
    const timers = flashTimers.current
    return () => {
      for (const timer of timers.values()) window.clearTimeout(timer)
      timers.clear()
    }
  }, [])

  const refresh = () => {
    void actions.refreshProjection(tabKey)
  }
  const goReview = () => {
    actions.setConversationView('review', tabKey)
  }
  const goPlan = () => {
    actions.setConversationView('plan', tabKey)
  }
  const refreshBtn = (label = '刷新会话') => (
    <button
      type="button"
      className="icon conv-card-refresh"
      title={label}
      aria-label={label}
      onClick={refresh}
    >
      <RefreshCw size={14} aria-hidden="true" />
    </button>
  )

  const cards: CardSpec[] = []
  const conversation = projection.conversation
  const caps = projection.capabilities
  const replay = projection.replay
  const replaying = isReplayProjection(projection)
  const blockers = projection.deliveryGate?.blockers ?? []

  if (replaying) {
    const coverageLabel = replay?.coverage === 'complete' ? '完整' : '不完整'
    cards.push({
      key: 'replay',
      tone: 'info',
      icon: History,
      title: '历史回放 · 只读',
      detail: (
        <>
          <p>
            {replay?.asOf
              ? `快照时间 · ${formatDateTime(replay.asOf)}`
              : '当前显示历史快照。'}
          </p>
          {replay?.unavailableReason ? <p className="warn">{replay.unavailableReason}</p> : null}
          <details className="conv-card-tech">
            <summary>回放详情</summary>
            <dl>
              <div>
                <dt>回放游标</dt>
                <dd>{replay?.cursor != null ? replay.cursor : '—'}</dd>
              </div>
              <div>
                <dt>覆盖范围</dt>
                <dd>{coverageLabel}</dd>
              </div>
            </dl>
          </details>
        </>
      ),
      actions: (
        <>
          <button
            type="button"
            className="btn primary"
            disabled={replayBusy}
            onClick={() => void replayControls.returnLive()}
          >
            <RotateCw size={13} aria-hidden="true" />
            {replayControls.busy === 'live' ? '正在返回…' : '返回实时'}
          </button>
          <button
            type="button"
            className="icon conv-card-refresh"
            title="刷新回放"
            aria-label="刷新回放"
            disabled={replayBusy}
            onClick={refresh}
          >
            <RefreshCw size={14} aria-hidden="true" />
          </button>
        </>
      ),
    })
  }

  const state = conversation.state
  if (state === 'canceled' || state === 'archived') {
    cards.push({
      key: 'state',
      tone: 'warn',
      icon: ShieldAlert,
      title: state === 'canceled' ? '会话已取消 · 只读' : '会话已归档 · 只读',
      detail: (
        <>
          <p>
            {caps?.reason ??
              (state === 'canceled'
                ? '会话已取消，保留历史记录，不能再发送新消息。'
                : '会话已归档，保留历史记录，不能再发送新消息。')}
          </p>
          <p>
            {state === 'archived'
              ? '归档记录会保留。新会话从空白草稿开始，不会自动带入当前内容。'
              : '取消前的记录会保留。新会话从空白草稿开始，不会自动带入当前内容。'}
          </p>
        </>
      ),
      actions: (
        <>
          <button type="button" className="btn primary" onClick={() => actions.newDraft()}>
            <Plus size={13} aria-hidden="true" />
            新建会话继续
          </button>
          <button type="button" className="btn" onClick={goReview}>
            <ShieldCheck size={13} aria-hidden="true" />
            查看交付评审
          </button>
          {refreshBtn()}
        </>
      ),
    })
  } else if (
    state === 'paused' ||
    projection.activeHoldId ||
    projection.dispatchControl?.action === 'hold'
  ) {
    const hold = projection.dispatchControl
    const reason =
      hold?.reason?.trim() ||
      caps?.reason?.trim() ||
      (state === 'paused' ? '会话调度已暂停。' : '调度已暂缓。')
    cards.push({
      key: 'paused',
      tone: 'warn',
      icon: PauseCircle,
      title: state === 'paused' ? '会话已暂停' : '调度已暂缓',
      detail: (
        <>
          <p>{reason}</p>
          <p>
            {caps?.canSend
              ? '在途尝试会继续；你仍可发送消息并进入队列，恢复调度后继续处理。'
              : '当前为只读状态，恢复调度后再继续发送。'}
          </p>
        </>
      ),
      actions: refreshBtn(),
    })
  }

  const plan = projection.plan
  if (
    plan &&
    !plan.authorized &&
    !['superseded', 'rejected', 'implemented', 'authorized'].includes(plan.state)
  ) {
    cards.push({
      key: 'plan',
      tone: 'info',
      icon: ClipboardList,
      title: `计划 v${plan.version} 待审阅`,
      detail: (
        <>
          <p>{firstLine(plan.summary, 140) || '方案已生成，等待确认范围与授权。'}</p>
          <p>尚未授权的计划不会执行写入；请在计划视图中核对步骤与权限。</p>
        </>
      ),
      actions: (
        <>
          <button type="button" className="btn primary" onClick={goPlan}>
            {replaying ? '查看当时的计划' : '查看计划'}
          </button>
          {refreshBtn()}
        </>
      ),
    })
  }

  const decisions = projection.decisions ?? []
  if (decisions.length) {
    cards.push({
      key: 'decisions',
      tone: 'warn',
      icon: AlertTriangle,
      title: `有 ${decisions.length} 项待决事项`,
      detail: (
        <ul>
          {decisions.slice(0, 2).map((decision) => (
            <li key={decision.id}>
              {decision.title || '待决事项'}
              {decision.projectCode ? ` · ${decision.projectCode}` : ''}
            </li>
          ))}
          {decisions.length > 2 ? <li>另有 {decisions.length - 2} 项待决事项</li> : null}
        </ul>
      ),
      actions: (
        <>
          <button type="button" className="btn primary" onClick={goReview}>
            {replaying ? '查看当时的决定' : '前往评审处理'}
          </button>
          {refreshBtn()}
        </>
      ),
    })
  }

  const recovery = projection.recovery ?? []
  if (recovery.length) {
    cards.push({
      key: 'recovery',
      tone: 'warn',
      icon: RotateCw,
      title: `有 ${recovery.length} 项恢复核对待处理`,
      detail: (
        <ul>
          {recovery.slice(0, 2).map((entry) => (
            <li key={entry.attempt.id}>
              尝试 {entry.attempt.id.slice(0, 10)} · {entry.attempt.harness} ·{' '}
              {entry.attempt.outcome}
              {entry.records.length ? ` · ${entry.records.length} 条核对记录` : ''}
            </li>
          ))}
          {recovery.length > 2 ? <li>另有 {recovery.length - 2} 项待核对</li> : null}
        </ul>
      ),
      actions: (
        <>
          <button type="button" className="btn primary" onClick={goReview}>
            {replaying ? '查看当时的核对记录' : '前往评审核对'}
          </button>
          {refreshBtn()}
        </>
      ),
    })
  }

  if (projection.deliveryGate?.enabled && blockers.length) {
    cards.push({
      key: 'delivery-blockers',
      tone: 'warn',
      icon: ShieldAlert,
      title: `交付门禁 · ${blockers.length} 项阻断`,
      detail: (
        <ul>
          {blockers.slice(0, 3).map((blocker, index) => (
            <li key={`${index}-${blocker}`}>{blocker}</li>
          ))}
          {blockers.length > 3 ? <li>另有 {blockers.length - 3} 项阻断原因</li> : null}
        </ul>
      ),
      actions: (
        <>
          <button type="button" className="btn primary" onClick={goReview}>
            {replaying ? '查看当时的交付评审' : '查看交付评审'}
          </button>
          {refreshBtn()}
        </>
      ),
    })
  } else if (projection.currentDelivery?.state === 'pending') {
    const delivery = projection.currentDelivery
    cards.push({
      key: 'delivery-pending',
      tone: 'info',
      icon: PackageCheck,
      title: `交付修订 v${delivery.revision} 待签收`,
      detail: (
        <>
          <p>
            {firstLine(delivery.evidence?.planSummary, 120) ||
              '报告已生成并冻结证据，等待核对、返工或签收。'}
          </p>
          <p>核对权限、Diff、检查与风险后再确认签收。</p>
        </>
      ),
      actions: (
        <>
          <button type="button" className="btn primary" onClick={goReview}>
            {replaying ? '查看当时的交付' : '查看交付'}
          </button>
          {refreshBtn()}
        </>
      ),
    })
  }

  const jobs = projection.retryableJobs ?? []
  if (jobs.length) {
    cards.push({
      key: 'jobs',
      tone: 'warn',
      icon: Workflow,
      title: `有 ${jobs.length} 项任务可重试`,
      detail: (
        <ul>
          {jobs.slice(0, 2).map((job) => (
            <li key={job.id}>
              {job.label || job.kind}
              {job.error ? ` · ${firstLine(job.error, 80)}` : ''}
            </li>
          ))}
          {jobs.length > 2 ? <li>另有 {jobs.length - 2} 项可重试任务</li> : null}
        </ul>
      ),
      actions: (
        <>
          <button type="button" className="btn" onClick={goReview}>
            {replaying ? '查看当时的任务记录' : '查看任务'}
          </button>
          {refreshBtn()}
        </>
      ),
    })
  }

  const cardCount = cards.length
  useEffect(() => {
    setExpandState((prev) => {
      if (prev.scopeKey !== scopeKey) return { scopeKey, expanded: false }
      if (!shouldCollapseCards(cardCount) && prev.expanded) {
        return { scopeKey, expanded: false }
      }
      return prev
    })
  }, [scopeKey, cardCount])

  if (!cardCount) return null

  const collapsible = shouldCollapseCards(cardCount)
  const expanded = collapsible && expandState.scopeKey === scopeKey && expandState.expanded
  const visibleCards = selectVisibleCards(cards, expanded)
  const hiddenCount = hiddenCardCount(cardCount, expanded)
  const hiddenCards = cards.slice(COLLAPSED_CARD_LIMIT)
  const items = projection.items ?? []

  const toggleExpanded = () => {
    setExpandState({ scopeKey, expanded: !expanded })
  }

  const locateItem = (itemId: string) => {
    if (typeof document === 'undefined' || !itemId) return
    const escaped =
      typeof CSS !== 'undefined' && typeof CSS.escape === 'function'
        ? CSS.escape(itemId)
        : itemId.replace(/["\\]/g, '\\$&')
    const target = document.querySelector<HTMLElement>(`[data-item-id="${escaped}"]`)
    if (!target) return
    if (typeof target.scrollIntoView === 'function') {
      target.scrollIntoView({
        block: 'center',
        behavior: prefersReducedMotion() ? 'auto' : 'smooth',
      })
    }
    const existing = flashTimers.current.get(target)
    if (existing !== undefined) window.clearTimeout(existing)
    target.classList.remove('conv-item-flash')
    // Force a reflow so locating the same item twice restarts the highlight.
    void target.offsetWidth
    target.classList.add('conv-item-flash')
    const timer = window.setTimeout(() => {
      target.classList.remove('conv-item-flash')
      flashTimers.current.delete(target)
    }, LOCATE_FLASH_MS)
    flashTimers.current.set(target, timer)
  }

  return (
    <div className="conv-cards" aria-label="会话提示">
      <div className="conv-cards-list" id={listId}>
        {visibleCards.map((card) => {
          const Icon = card.icon
          const locateTarget = findLocateItem(card.key, items)
          return (
            <section key={card.key} className={`conv-card conv-card--${card.tone}`}>
              <span className="conv-card-icon" aria-hidden="true">
                <Icon size={16} />
              </span>
              <div className="conv-card-body">
                <strong>{card.title}</strong>
                <div className="conv-card-text">{card.detail}</div>
                <div className="conv-card-actions">
                  {locateTarget ? (
                    <button
                      type="button"
                      className="btn conv-card-locate"
                      title="在时间线中定位相关记录"
                      aria-label="定位到时间线"
                      onClick={() => locateItem(locateTarget.id)}
                    >
                      <LocateFixed size={13} aria-hidden="true" />
                      定位到时间线
                    </button>
                  ) : null}
                  {card.actions}
                </div>
              </div>
            </section>
          )
        })}
      </div>
      {collapsible ? (
        <div className="conv-cards-toggle-row">
          <button
            type="button"
            className="conv-cards-toggle"
            aria-expanded={expanded}
            aria-controls={listId}
            title={
              expanded
                ? `收起其余 ${hiddenCards.length} 项会话提示`
                : `展开其余提示：${hiddenCards.map((card) => card.title).join('、')}`
            }
            onClick={toggleExpanded}
          >
            <ChevronDown className="conv-cards-toggle-chevron" size={14} aria-hidden="true" />
            <span className="conv-cards-toggle-label">
              {expanded ? '收起提示' : `另有 ${hiddenCount} 项会话提示`}
            </span>
          </button>
        </div>
      ) : null}
    </div>
  )
}
