import { useMemo } from 'react'
import {
  BookOpen,
  Check,
  FileCode,
  GitFork,
  ListChecks,
  MessageCircle,
  MessageSquare,
  Search,
  Sparkles,
  Workflow,
} from 'lucide-react'
import type { StudioTarget, StudioTargetKind, WorkConversationListItem } from '../../types'
import { useStudio, useStudioActions, useStudioStore } from '../store'
import {
  findTarget,
  formatShortTime,
  isTargetTaskCapable,
  makeDefaultDraft,
  pickDefaultTarget,
  targetInitials,
  targetKeyOf,
  type DraftState,
} from '../types'
import Composer from './Composer'
import { EMPTY_IDS, STATE_LABEL, TARGET_KIND_LABEL, patchForTargetSelection } from './helpers'

const KIND_PRIORITY: Record<StudioTargetKind, number> = {
  team: 0,
  agent: 1,
  model: 2,
  bot: 3,
  engine: 4,
}

function targetSubtitle(target: StudioTarget): string {
  const bio = target.bio?.trim()
  if (bio) return bio
  switch (target.kind) {
    case 'team':
      return '汇总成员进展，协调分工与交付'
    case 'agent':
      return '按角色档案回复或执行任务'
    case 'model':
      return '直接问答与普通回复'
    case 'bot':
      return '按 Bot 权限与项目范围回复'
    case 'engine':
      return '引擎直连，仅使用已验证能力'
    default:
      return '可作为收件人'
  }
}

function recentSubtitle(item: WorkConversationListItem): string {
  const projectText = item.studio?.projectCodes?.length
    ? item.studio.projectCodes.join(' + ')
    : item.primaryProjectCode ?? ''
  const targetText = item.studio?.lastTargetName ? `发给 ${item.studio.lastTargetName}` : ''
  if (projectText || targetText) return [projectText, targetText].filter(Boolean).join(' · ')
  return item.lastItemPreview || `${item.memberCount} 位成员`
}

function recentTail(item: WorkConversationListItem): string {
  const state = item.conversation.state
  if (state !== 'active') return STATE_LABEL[state] ?? state
  if (item.activeAttemptCount > 0) return '进行中'
  if (item.pendingInputCount > 0) return `待处理 ${item.pendingInputCount}`
  if (item.studio?.pendingReasons?.length) return '待处理'
  return formatShortTime(item.conversation.updatedAt)
}

function focusComposerAtEnd() {
  window.requestAnimationFrame(() => {
    const input = document.getElementById('message') as HTMLTextAreaElement | null
    if (!input) return
    input.focus({ preventScroll: true })
    const end = input.value.length
    try {
      input.setSelectionRange(end, end)
    } catch {
      // ignore selection failures
    }
  })
}

export interface NewSessionProps {
  tabKey: string
}

export default function NewSession({ tabKey }: NewSessionProps) {
  const actions = useStudioActions()
  const store = useStudioStore()
  const targets = useStudio((state) => state.targets)
  const projects = useStudio((state) => state.projects)
  const conversations = useStudio((state) => state.conversations)
  const draftTargetKey = useStudio((state) =>
    state.activeTab ? state.drafts[state.activeTab]?.targetKey ?? null : null,
  )
  // Keep the selector subscribed so project selection updates remain reflected in the subtitle.
  const draftProjectIds = useStudio((state) =>
    state.activeTab ? state.drafts[state.activeTab]?.projectIds ?? EMPTY_IDS : EMPTY_IDS,
  )

  const defaultTarget = pickDefaultTarget(targets)
  const effectiveTargetKey =
    draftTargetKey ?? (defaultTarget ? targetKeyOf(defaultTarget) : null)

  const featured = useMemo(
    () =>
      targets
        .toSorted((left, right) => KIND_PRIORITY[left.kind] - KIND_PRIORITY[right.kind])
        .slice(0, 3),
    [targets],
  )

  const selectTarget = (target: StudioTarget) => {
    const current = store.getState().drafts[tabKey] ?? makeDefaultDraft()
    actions.updateDraft(tabKey, patchForTargetSelection(target, current))
    focusComposerAtEnd()
  }

  const appendPrompt = (text: string, patch?: Partial<DraftState>) => {
    const current = store.getState().drafts[tabKey] ?? makeDefaultDraft()
    const existing = current.body
    const next = existing.trim()
      ? `${existing}${/\s$/.test(existing) ? '' : '\n'}${text}`
      : text
    actions.updateDraft(tabKey, { body: next, ...patch })
    focusComposerAtEnd()
  }

  const appendCodePrompt = () => {
    const current = store.getState().drafts[tabKey] ?? makeDefaultDraft()
    const target = findTarget(targets, current.targetKey) ?? defaultTarget
    if (isTargetTaskCapable(target)) {
      appendPrompt('请在这个项目中实现以下需求：\n', { route: 'task', intent: 'auto' })
    } else {
      appendPrompt('请帮我实现以下需求：\n', { route: 'reply', intent: 'ask' })
    }
  }

  const selectedProjectCount = draftProjectIds.length

  return (
    <section className="new-thread conv-new" aria-label="新会话">
      <div className="conv-new-hero">
        <span className="conv-new-mark" aria-hidden="true">
          <Sparkles size={23} />
        </span>
        <div className="conv-new-hero-text">
          <h1>想找谁帮忙？</h1>
          <p className="conv-new-sub">
            选择一位收件人，或者直接描述你遇到的问题。可以只是问问，也可以让 Matrix
            协调多个项目一起处理。
          </p>
        </div>
      </div>

      <div className="conv-new-section-title">
        <span>选择收件人</span>
        <small>
          {selectedProjectCount > 0
            ? `已选 ${selectedProjectCount} 个项目`
            : projects.length
              ? `${projects.length} 个项目可用`
              : '无项目也可以直接问答'}
        </small>
      </div>

      {featured.length ? (
        <>
          <div className="conv-targets" role="group" aria-label="选择收件人">
            {featured.map((target) => {
              const key = targetKeyOf(target)
              const selected = key === effectiveTargetKey
              return (
                <button
                  key={key}
                  type="button"
                  className="conv-target-card"
                  aria-pressed={selected}
                  title={`发给 ${target.name} · ${TARGET_KIND_LABEL[target.kind]}`}
                  onClick={() => selectTarget(target)}
                >
                  <span
                    className={`conv-avatar conv-avatar--${target.kind}`}
                    aria-hidden="true"
                  >
                    {targetInitials(target.name)}
                  </span>
                  <span className="conv-target-body">
                    <strong>{target.name}</strong>
                    <small>{targetSubtitle(target)}</small>
                  </span>
                  {selected ? (
                    <Check size={15} className="conv-target-check" aria-hidden="true" />
                  ) : null}
                </button>
              )
            })}
          </div>
          {targets.length > featured.length ? (
            <p className="conv-new-more">
              还有 {targets.length - featured.length} 个对象，可在输入框的收件人菜单中切换。
            </p>
          ) : null}
        </>
      ) : (
        <div className="conv-targets-empty">
          <strong>还没有可用对象</strong>
          <span>请先在设置中配置模型、引擎、Agent 或 Bot；配置完成后会自动出现在这里。</span>
        </div>
      )}

      <Composer key={tabKey} activeTab={tabKey} projection={null} />

      <div className="conv-new-tools">
        <div className="conv-suggestions" role="group" aria-label="快捷提示">
          <span className="conv-suggestions-label">试试：</span>
          <button
            type="button"
            className="conv-suggestion"
            onClick={() => appendPrompt('请解释一下：\n')}
          >
            <MessageCircle size={14} aria-hidden="true" />
            提问
          </button>
          <button
            type="button"
            className="conv-suggestion"
            onClick={() => appendPrompt('帮我排查这个问题：\n')}
          >
            <Search size={14} aria-hidden="true" />
            排查问题
          </button>
          <button type="button" className="conv-suggestion" onClick={appendCodePrompt}>
            <FileCode size={14} aria-hidden="true" />
            写代码
          </button>
          <button
            type="button"
            className="conv-suggestion"
            onClick={() => appendPrompt('请先只做计划，不要修改文件：\n', { intent: 'plan' })}
          >
            <ListChecks size={14} aria-hidden="true" />
            做计划
          </button>
        </div>
        <div className="quick-commands conv-quick">
          <button
            type="button"
            title="打开 AI 编排"
            onClick={() => actions.openPage('orchestration')}
          >
            <Workflow size={15} aria-hidden="true" />
            <span>AI 编排</span>
          </button>
          <button
            type="button"
            title="管理技能与 MCP 服务器"
            onClick={() => actions.openPage('library')}
          >
            <BookOpen size={15} aria-hidden="true" />
            <span>技能库</span>
          </button>
        </div>
      </div>

      <div className="conv-recent-section">
        <div className="conv-new-section-title">
          <span>最近会话</span>
          {conversations.length ? <small>共 {conversations.length} 个</small> : null}
        </div>
        {conversations.length ? (
          <div className="conv-recent" aria-label="最近会话">
            {conversations.slice(0, 5).map((item) => {
              const RecentIcon =
                item.conversation.kind === 'team' || item.memberCount > 1
                  ? GitFork
                  : MessageSquare
              const title =
                item.conversation.title || item.conversation.code || '未命名会话'
              return (
                <button
                  key={item.conversation.id}
                  type="button"
                  className="conv-recent-item"
                  onClick={() => {
                    void actions.openConversation(item.conversation.id)
                  }}
                >
                  <span className="conv-recent-icon" aria-hidden="true">
                    <RecentIcon size={15} />
                  </span>
                  <span className="conv-recent-body">
                    <strong>{title}</strong>
                    <small>{recentSubtitle(item)}</small>
                  </span>
                  <span className="conv-recent-tail">{recentTail(item)}</span>
                </button>
              )
            })}
          </div>
        ) : (
          <p className="conv-recent-empty">
            还没有最近会话。发出第一条消息后，会话会出现在这里。
          </p>
        )}
      </div>
    </section>
  )
}
