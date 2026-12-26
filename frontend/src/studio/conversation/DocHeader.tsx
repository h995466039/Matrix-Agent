import {
  useCallback,
  useEffect,
  useRef,
  useState,
  type KeyboardEvent as ReactKeyboardEvent,
} from 'react'
import {
  ChevronDown,
  ChevronUp,
  ClipboardList,
  Columns3,
  Copy,
  Download,
  FileText,
  GitBranch,
  History,
  Keyboard,
  MessageSquare,
  MoreHorizontal,
  Network,
  Plus,
  RefreshCw,
  RotateCw,
  Search,
  ShieldCheck,
  Trash2,
  Users,
} from 'lucide-react'
import type { LucideIcon } from 'lucide-react'
import type { ConversationProjection } from '../../types'
import { useStudio, useStudioActions, useStudioStore } from '../store'
import { forgetDraftAttachment } from '../attachments'
import { formatShortTime, type StudioConversationView, type StudioLens } from '../types'
import {
  STATE_LABEL,
  VIEW_META,
  formatDateTime,
  isReplayProjection,
  viewLensMatch,
} from './helpers'
import { useReplayControls } from './useReplayControls'
import { copyTextToClipboard } from './clipboard'
import { buildConversationMarkdown, conversationMarkdownFilename } from './conversationExport'
import { cleanTitle } from '../shell/utils'
import ChatSettingsMenu from './ChatSettingsMenu'

export interface DocHeaderProps {
  tabKey: string
  isDraft: boolean
  view: StudioConversationView
  lens: StudioLens
  projection: ConversationProjection | null
  loading: boolean
  onOpenSearch?: () => void
  onNavigateUser?: (direction: 'prev' | 'next') => void
  onOpenShortcuts?: () => void
}

type HeaderPop = 'clock' | 'more' | null

function handleMenuKeys(event: ReactKeyboardEvent<HTMLDivElement>) {
  if (!['ArrowDown', 'ArrowUp', 'Home', 'End'].includes(event.key)) return
  const items = Array.from(
    event.currentTarget.querySelectorAll<HTMLButtonElement>('[role="menuitem"]:not(:disabled)'),
  )
  if (!items.length) return
  event.preventDefault()
  const current = items.indexOf(document.activeElement as HTMLButtonElement)
  const next =
    event.key === 'Home'
      ? 0
      : event.key === 'End'
        ? items.length - 1
        : event.key === 'ArrowDown'
          ? (current + 1 + items.length) % items.length
          : (current - 1 + items.length) % items.length
  items[next]?.focus()
}

const SWITCH_ITEMS: Array<{
  view: 'chat' | 'plan' | 'team' | 'swarm' | 'review'
  icon: LucideIcon
}> = [
  { view: 'chat', icon: MessageSquare },
  { view: 'plan', icon: ClipboardList },
  { view: 'team', icon: Network },
  { view: 'swarm', icon: Columns3 },
  { view: 'review', icon: ShieldCheck },
]

export default function DocHeader({
  tabKey,
  isDraft,
  view,
  lens,
  projection,
  loading,
  onOpenSearch,
  onNavigateUser,
  onOpenShortcuts,
}: DocHeaderProps) {
  const actions = useStudioActions()
  const store = useStudioStore()
  const headerRef = useRef<HTMLElement>(null)
  const clockBtnRef = useRef<HTMLButtonElement>(null)
  const moreBtnRef = useRef<HTMLButtonElement>(null)
  const [openPop, setOpenPop] = useState<HeaderPop>(null)
  const replayControls = useReplayControls(isDraft ? null : tabKey)
  const replayBusy = replayControls.busy !== null

  const draftTitle = useStudio((state) => {
    if (!isDraft) return ''
    const body = state.drafts[tabKey]?.body ?? ''
    const line = body
      .split(/\r?\n/)
      .map((part) => part.trim())
      .find(Boolean)
    return line ? line.slice(0, 48) : ''
  })
  const draftBranch = useStudio((state) => {
    if (!isDraft) return ''
    const ids = state.drafts[tabKey]?.projectIds ?? []
    for (const id of ids) {
      const project = state.projects.find((item) => item.id === id)
      if (project?.branch) return project.branch
    }
    return ''
  })
  const listTitle = useStudio((state) => {
    if (isDraft) return ''
    const item = state.conversations.find((entry) => entry.conversation.id === tabKey)
    return item?.conversation.title ?? ''
  })

  useEffect(() => {
    setOpenPop(null)
  }, [tabKey])

  useEffect(() => {
    if (!openPop) return
    const focusId = window.requestAnimationFrame(() => {
      headerRef.current
        ?.querySelector<HTMLElement>('.conv-doc-pop button:not(:disabled)')
        ?.focus({ preventScroll: true })
    })
    const onPointerDown = (event: PointerEvent) => {
      if (headerRef.current && !headerRef.current.contains(event.target as Node)) {
        setOpenPop(null)
      }
    }
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key !== 'Escape') return
      event.preventDefault()
      const which = openPop
      setOpenPop(null)
      window.requestAnimationFrame(() => {
        ;(which === 'clock' ? clockBtnRef.current : moreBtnRef.current)?.focus({
          preventScroll: true,
        })
      })
    }
    document.addEventListener('pointerdown', onPointerDown, true)
    document.addEventListener('keydown', onKeyDown)
    return () => {
      window.cancelAnimationFrame(focusId)
      document.removeEventListener('pointerdown', onPointerDown, true)
      document.removeEventListener('keydown', onKeyDown)
    }
  }, [openPop])

  const changeView = useCallback(
    (next: 'chat' | 'plan' | 'team' | 'swarm' | 'review') => {
      if (next === 'team') {
        actions.setLens('star')
        actions.setConversationView('team', tabKey)
      } else if (next === 'swarm') {
        actions.setLens('swarm')
        actions.setConversationView('swarm', tabKey)
      } else {
        actions.setConversationView(next, tabKey)
      }
    },
    [actions, tabKey],
  )

  const refresh = useCallback(() => {
    setOpenPop(null)
    if (isDraft) return
    void actions.refreshProjection(tabKey).then((result) => {
      if (result) actions.showToast('会话已刷新', undefined, 'ok')
      else actions.showToast('刷新失败', '无法读取会话当前状态，请稍后重试。', 'error')
    })
  }, [actions, isDraft, tabKey])

  const copyText = useCallback(
    async (text: string, okTitle: string) => {
      setOpenPop(null)
      const copied = await copyTextToClipboard(text)
      if (copied) {
        actions.showToast(okTitle, undefined, 'ok')
      } else {
        actions.showToast('复制失败', '当前环境无法写入剪贴板，请手动选择文本复制。', 'warn')
      }
    },
    [actions],
  )

  const conversationMarkdown = useCallback(() => {
    if (!projection) return ''
    return buildConversationMarkdown({
      conversation: projection.conversation,
      items: projection.items,
      attachments: projection.attachments,
    })
  }, [projection])

  const copyConversationMarkdown = useCallback(async () => {
    setOpenPop(null)
    const markdown = conversationMarkdown()
    if (!markdown) return
    const copied = await copyTextToClipboard(markdown)
    if (copied) {
      actions.showToast('已复制会话 Markdown', '包含按顺序排列的用户与助手消息。', 'ok')
    } else {
      actions.showToast('复制失败', '当前环境无法写入剪贴板，请改用导出文件。', 'warn')
    }
  }, [actions, conversationMarkdown])

  const downloadConversationMarkdown = useCallback(() => {
    setOpenPop(null)
    if (!projection) return
    const markdown = conversationMarkdown()
    const filename = conversationMarkdownFilename(
      projection.conversation.title,
      projection.conversation.id,
    )
    try {
      const blob = new Blob([markdown], { type: 'text/markdown;charset=utf-8' })
      const url = URL.createObjectURL(blob)
      const link = document.createElement('a')
      link.href = url
      link.download = filename
      link.style.display = 'none'
      document.body.appendChild(link)
      link.click()
      link.remove()
      window.setTimeout(() => URL.revokeObjectURL(url), 1500)
      actions.showToast('已导出会话 Markdown', filename, 'ok')
    } catch {
      actions.showToast('导出失败', '当前环境无法创建下载文件。', 'warn')
    }
  }, [actions, conversationMarkdown, projection])

  const conversation = projection?.conversation ?? null
  const replay = isReplayProjection(projection)
  const rawTitle = isDraft
    ? draftTitle
    : conversation?.title?.trim() || listTitle
  const title = cleanTitle(rawTitle) || (isDraft || rawTitle ? rawTitle : loading ? '正在载入会话…' : '未命名会话')
  const branch = isDraft
    ? draftBranch || '草稿'
    : projection
      ? projection.bindings.find((binding) => binding.branch)?.branch ||
        conversation?.code ||
        conversation?.id ||
        ''
      : ''
  const branchTitle = isDraft
    ? draftBranch
      ? `草稿 · 分支 ${draftBranch}`
      : '草稿（未发送）'
    : projection
      ? `分支 ${branch} · 会话 ${conversation?.id ?? ''}`
      : ''
  const state = conversation?.state ?? 'active'
  const activeMap = viewLensMatch(view, lens)
  const groupRoom = !isDraft ? projection?.studio?.group ?? null : null

  return (
    <header id="doc" className="conv-doc" ref={headerRef}>
      <span className="conv-doc-icon" aria-hidden="true">
        {groupRoom ? <Users size={17} /> : <FileText size={17} />}
      </span>
      <h1 className="ellipsis conv-doc-title" title={title}>
        {title}
      </h1>
      {branch && !groupRoom ? (
        <span className="branch conv-branch" title={branchTitle}>
          <GitBranch size={13} aria-hidden="true" />
          <span className="ellipsis conv-branch-label">{branch}</span>
        </span>
      ) : null}
      {groupRoom ? (
        <span
          className="branch conv-branch conv-group-branch"
          title={`Bot 群聊 · ${groupRoom.members.length} 位成员 · 输入 @成员名 指定回应`}
        >
          <Users size={13} aria-hidden="true" />
          <span className="ellipsis conv-branch-label">
            Bot 群聊 · {groupRoom.members.length} 位成员
          </span>
        </span>
      ) : null}
      {conversation && state !== 'active' ? (
        <span className={`conv-badge conv-badge--${state}`} title={`会话状态：${STATE_LABEL[state] ?? state}`}>
          {STATE_LABEL[state] ?? state}
        </span>
      ) : null}
      {replay ? (
        <span className="conv-badge conv-badge--replay" title="当前显示历史快照，只读">
          <History size={11} aria-hidden="true" />
          历史回放
        </span>
      ) : null}

      {!groupRoom ? (
        <div className="row switch conv-switch" role="group" aria-label="会话视图">
          {SWITCH_ITEMS.map((item) => {
            const meta = VIEW_META[item.view]
            const active = activeMap[item.view]
            const Icon = item.icon
            return (
              <button
                key={item.view}
                type="button"
                className="conv-switch-btn"
                aria-pressed={active}
                aria-label={meta.hint}
                title={meta.hint}
                onClick={() => changeView(item.view)}
              >
                <Icon size={15} aria-hidden="true" />
                <span className="conv-switch-label">{meta.label}</span>
              </button>
            )
          })}
        </div>
      ) : null}

      {onOpenSearch ? (
        <button
          type="button"
          className="icon conv-doc-search"
          aria-label="在会话中搜索"
          title="在会话中搜索 · Ctrl/⌘ F"
          onClick={() => {
            setOpenPop(null)
            onOpenSearch()
          }}
        >
          <Search size={16} aria-hidden="true" />
        </button>
      ) : null}
      {!isDraft ? <ChatSettingsMenu /> : null}
      <button
        ref={clockBtnRef}
        type="button"
        className="icon"
        disabled={isDraft}
        aria-haspopup="dialog"
        aria-expanded={openPop === 'clock'}
        aria-label="回放与刷新"
        title={isDraft ? '新会话尚无历史记录' : '回放与刷新'}
        onClick={() => setOpenPop((current) => (current === 'clock' ? null : 'clock'))}
      >
        <History size={16} aria-hidden="true" />
      </button>
      <button
        ref={moreBtnRef}
        type="button"
        className="icon"
        aria-haspopup="menu"
        aria-expanded={openPop === 'more'}
        aria-label="更多会话操作"
        title="更多会话操作"
        onClick={() => setOpenPop((current) => (current === 'more' ? null : 'more'))}
      >
        <MoreHorizontal size={17} aria-hidden="true" />
      </button>

      {openPop === 'clock' ? (
        <div className="conv-doc-pop" role="dialog" aria-label="回放与刷新">
          <h3>回放与刷新</h3>
          {projection ? (
            <>
              <div className="conv-pop-meta">
                <div className="conv-pop-row">
                  <span>会话状态</span>
                  <b>{STATE_LABEL[state] ?? state}</b>
                </div>
                <div className="conv-pop-row">
                  <span>修订</span>
                  <b>r{conversation?.revision ?? 0}</b>
                </div>
                <div className="conv-pop-row">
                  <span>视图模式</span>
                  <b>{replay ? '历史回放' : '实时'}</b>
                </div>
                {replay ? (
                  <>
                    <div className="conv-pop-row">
                      <span>快照时点</span>
                      <b>{formatDateTime(projection.replay?.asOf) || '—'}</b>
                    </div>
                    <div className="conv-pop-row">
                      <span>覆盖</span>
                      <b>{projection.replay?.coverage === 'complete' ? '完整' : '不完整'}</b>
                    </div>
                    {projection.replay?.cursor != null ? (
                      <div className="conv-pop-row">
                        <span>游标</span>
                        <b>{projection.replay.cursor}</b>
                      </div>
                    ) : null}
                    {projection.replay?.latestCursor != null ? (
                      <div className="conv-pop-row">
                        <span>最新游标</span>
                        <b>{projection.replay.latestCursor}</b>
                      </div>
                    ) : null}
                  </>
                ) : (
                  <div className="conv-pop-row">
                    <span>已保存快照</span>
                    <b>{projection.replay?.snapshots.length ?? 0} 个</b>
                  </div>
                )}
              </div>
              {replay && projection.replay?.unavailableReason ? (
                <p className="conv-pop-warn">{projection.replay.unavailableReason}</p>
              ) : null}
              {projection.replay?.snapshots.length ? (
                <>
                  <div className="conv-snap-hint">
                    {replay ? '切换历史快照（只读）' : '选择快照进入只读回放'}
                  </div>
                  <div className="conv-snap-list" aria-label="快照列表">
                    {(replay
                      ? projection.replay.snapshots
                      : projection.replay.snapshots.slice(-4)
                    )
                      .toReversed()
                      .map((snapshot) => {
                        const currentSnapshot =
                          replay && projection.replay?.cursor === snapshot.cursor
                        const label = snapshot.label || formatDateTime(snapshot.createdAt)
                        return (
                          <button
                            type="button"
                            key={snapshot.cursor}
                            className={`conv-snap-row conv-snap-pick${currentSnapshot ? ' is-current' : ''}`}
                            disabled={replayBusy || currentSnapshot}
                            aria-label={`回放快照 c${snapshot.cursor}：${label}`}
                            aria-current={currentSnapshot ? 'true' : undefined}
                            title={
                              currentSnapshot
                                ? '当前正在查看该快照'
                                : '查看此快照的历史回放（只读，不发送任何写操作）'
                            }
                            onClick={() => {
                              if (currentSnapshot) return
                              void replayControls.enterReplay(snapshot.cursor).then((ok) => {
                                if (ok) setOpenPop(null)
                              })
                            }}
                          >
                            <span>c{snapshot.cursor}</span>
                            <span className="ellipsis" title={label}>
                              {label}
                            </span>
                            <span className="conv-snap-go">
                              {replayControls.busy === snapshot.cursor
                                ? '载入中…'
                                : currentSnapshot
                                  ? '当前'
                                  : '回放'}
                            </span>
                          </button>
                        )
                      })}
                  </div>
                </>
              ) : null}
              <div className="conv-pop-actions">
                <button
                  type="button"
                  className="btn primary"
                  disabled={replayBusy}
                  onClick={() => {
                    setOpenPop(null)
                    if (replay) void replayControls.returnLive()
                    else refresh()
                  }}
                >
                  {replay ? (
                    <RotateCw size={13} aria-hidden="true" />
                  ) : (
                    <RefreshCw size={13} aria-hidden="true" />
                  )}
                  {replayControls.busy === 'live'
                    ? '正在返回…'
                    : replay
                      ? '返回实时'
                      : '刷新会话'}
                </button>
                {!replay && conversation ? (
                  <small className="conv-pop-foot">
                    更新于 {formatShortTime(conversation.updatedAt) || '—'}
                  </small>
                ) : null}
              </div>
            </>
          ) : (
            <p className="conv-pop-note">
              {loading ? '正在载入会话信息…' : '暂时无法读取会话信息，请刷新重试。'}
            </p>
          )}
        </div>
      ) : null}

      {openPop === 'more' ? (
        <div className="conv-doc-pop conv-doc-pop--menu" role="menu" aria-label="会话操作">
          <h3>会话操作</h3>
          <div className="conv-doc-menu" onKeyDown={handleMenuKeys}>
            {!isDraft && onOpenSearch ? (
              <button
                type="button"
                role="menuitem"
                className="conv-doc-menu-item"
                onClick={() => {
                  setOpenPop(null)
                  onOpenSearch()
                }}
              >
                <Search size={14} aria-hidden="true" />
                <span className="flex">搜索会话内容</span>
                <kbd>Ctrl F</kbd>
              </button>
            ) : null}
            {!isDraft && onNavigateUser ? (
              <>
                <button
                  type="button"
                  role="menuitem"
                  className="conv-doc-menu-item"
                  onClick={() => {
                    setOpenPop(null)
                    onNavigateUser('prev')
                  }}
                >
                  <ChevronUp size={14} aria-hidden="true" />
                  <span className="flex">上一条我的消息</span>
                  <kbd>Alt ↑</kbd>
                </button>
                <button
                  type="button"
                  role="menuitem"
                  className="conv-doc-menu-item"
                  onClick={() => {
                    setOpenPop(null)
                    onNavigateUser('next')
                  }}
                >
                  <ChevronDown size={14} aria-hidden="true" />
                  <span className="flex">下一条我的消息</span>
                  <kbd>Alt ↓</kbd>
                </button>
              </>
            ) : null}
            {onOpenShortcuts ? (
              <button
                type="button"
                role="menuitem"
                className="conv-doc-menu-item"
                onClick={() => {
                  setOpenPop(null)
                  onOpenShortcuts()
                }}
              >
                <Keyboard size={14} aria-hidden="true" />
                <span className="flex">键盘快捷键</span>
                <kbd>?</kbd>
              </button>
            ) : null}
            {!isDraft && projection?.items.some((item) => item.kind === 'message') ? (
              <>
                <button
                  type="button"
                  role="menuitem"
                  className="conv-doc-menu-item"
                  onClick={() => void copyConversationMarkdown()}
                >
                  <Copy size={14} aria-hidden="true" />
                  <span className="flex">复制会话为 Markdown</span>
                </button>
                <button
                  type="button"
                  role="menuitem"
                  className="conv-doc-menu-item"
                  onClick={downloadConversationMarkdown}
                >
                  <Download size={14} aria-hidden="true" />
                  <span className="flex">导出会话 Markdown</span>
                </button>
              </>
            ) : null}
            {!isDraft ? (
              <button type="button" role="menuitem" className="conv-doc-menu-item" onClick={refresh}>
                <RefreshCw size={14} aria-hidden="true" />
                刷新会话
              </button>
            ) : null}
            {!isDraft && conversation ? (
              <button
                type="button"
                role="menuitem"
                className="conv-doc-menu-item"
                onClick={() => void copyText(conversation.id, '已复制会话 ID')}
              >
                <Copy size={14} aria-hidden="true" />
                复制会话 ID
              </button>
            ) : null}
            {!isDraft ? (
              <button
                type="button"
                role="menuitem"
                className="conv-doc-menu-item"
                onClick={() => void copyText(title, '已复制标题')}
              >
                <Copy size={14} aria-hidden="true" />
                复制标题
              </button>
            ) : null}
            <button
              type="button"
              role="menuitem"
              className="conv-doc-menu-item"
              onClick={() => {
                setOpenPop(null)
                actions.newDraft()
              }}
            >
              <Plus size={14} aria-hidden="true" />
              新建会话
            </button>
            {isDraft ? (
              <button
                type="button"
                role="menuitem"
                className="conv-doc-menu-item"
                onClick={() => {
                  setOpenPop(null)
                  const current = store.getState().drafts[tabKey]
                  if (!current) return
                  const snapshot = {
                    body: current.body ?? '',
                    attachments: [...(current.attachments ?? [])],
                    skillBindings: [...(current.skillBindings ?? [])],
                  }
                  const hasContent =
                    snapshot.body.trim().length > 0 ||
                    snapshot.attachments.length > 0 ||
                    snapshot.skillBindings.length > 0
                  actions.clearDraft(tabKey)
                  if (!hasContent) return
                  const attachmentIds = snapshot.attachments
                    .map((attachment) => attachment.id)
                    .filter(Boolean)
                  const cleanupTimer = window.setTimeout(() => {
                    for (const id of attachmentIds) forgetDraftAttachment(id)
                  }, 8600)
                  actions.showToast(
                    '已清空草稿',
                    snapshot.attachments.length
                      ? '正文、附件与技能绑定已移除。'
                      : '正文与技能绑定已移除。',
                    'info',
                    {
                      label: '撤销',
                      onClick: () => {
                        window.clearTimeout(cleanupTimer)
                        if (!store.getState().drafts[tabKey]) return
                        actions.updateDraft(tabKey, snapshot)
                        window.requestAnimationFrame(() => {
                          document.getElementById('message')?.focus({ preventScroll: true })
                        })
                      },
                    },
                  )
                }}
              >
                <Trash2 size={14} aria-hidden="true" />
                清空草稿
              </button>
            ) : null}
          </div>
        </div>
      ) : null}
    </header>
  )
}
