import { useLayoutEffect, useMemo, useRef, useState } from 'react'
import {
  Check,
  FolderGit2,
  GitBranch,
  LayoutGrid,
  MessageSquare,
  Sparkles,
  Workflow,
} from 'lucide-react'
import type { StudioTargetKind } from '../../types'
import { useStudio, useStudioActions } from '../store'
import { errorText, formatShortTime } from '../types'
import { playBrandDraw } from '../shell/motion'
import Composer, { type ComposerHandle } from './Composer'
import {
  buildStarterPrompts,
  resolveSelectedProjects,
  selectRecentConversations,
  type StarterPrompt,
} from './newSessionModel'
import './newSession.css'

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
  const conversations = useStudio((state) => state.conversations)
  const projects = useStudio((state) => state.projects)
  const draft = useStudio((state) => state.drafts[tabKey])
  const composerRef = useRef<ComposerHandle>(null)
  const wavesRef = useRef<SVGSVGElement>(null)
  const [appliedStarter, setAppliedStarter] = useState<{ tabKey: string; text: string } | null>(
    null,
  )

  const draftProjectIds = draft?.projectIds
  const selectedProjects = useMemo(
    () => resolveSelectedProjects(draftProjectIds, projects),
    [draftProjectIds, projects],
  )
  const starters = useMemo(() => buildStarterPrompts(selectedProjects), [selectedProjects])
  const recentConversations = useMemo(
    () => selectRecentConversations(conversations, projects),
    [conversations, projects],
  )
  const appliedStarterText =
    appliedStarter &&
    appliedStarter.tabKey === tabKey &&
    starters.some((starter) => starter.text === appliedStarter.text)
      ? appliedStarter.text
      : null
  const hasDraftContent = Boolean(
    draft && ((draft.body ?? '').trim().length > 0 || (draft.attachments?.length ?? 0) > 0),
  )

  const runStartAction = (key: 'agent' | 'bot' | 'team' | 'plan') => {
    if (key === 'plan') {
      composerRef.current?.setMode('plan')
      return
    }
    composerRef.current?.openRecipient(key as StudioTargetKind, GROUP_QUERY[key])
  }

  const applyStarter = (starter: StarterPrompt) => {
    composerRef.current?.prefill(starter.text)
    setAppliedStarter({ tabKey, text: starter.text })
  }

  const openRecentConversation = (id: string) => {
    void actions.openConversation(id).catch((error: unknown) => {
      actions.showToast('无法打开会话', errorText(error), 'error')
    })
  }

  // Start the strand draw-in before paint (layout effect), and replay it when
  // switching between fresh draft tabs. The shared helper honours system
  // reduced-motion, the html attribute and the saved app preference.
  useLayoutEffect(() => {
    const svg = wavesRef.current
    if (!svg) return
    const animations = playBrandDraw(svg)
    return () => {
      for (const animation of animations) animation.cancel()
    }
  }, [tabKey])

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

      <section className="ns-context" aria-label="项目上下文与起始建议">
        <div className="ns-context-head">
          <span className="ns-context-label">
            <FolderGit2 size={14} aria-hidden="true" />
            项目上下文
          </span>
          {selectedProjects.length ? (
            <div className="ns-context-chips" aria-label="已选项目">
              {selectedProjects.map((project) => (
                <span className="ns-project-chip" key={project.id}>
                  <code>{project.code || project.name || project.id}</code>
                  {project.name && project.name !== project.code ? (
                    <span className="ns-project-chip-name">{project.name}</span>
                  ) : null}
                  {project.branch ? (
                    <span className="ns-project-chip-branch">
                      <GitBranch size={11} aria-hidden="true" />
                      {project.branch}
                    </span>
                  ) : null}
                </span>
              ))}
            </div>
          ) : (
            <span className="ns-context-hint">在下方选择项目后，可获得项目专属起始建议</span>
          )}
          {hasDraftContent ? (
            <span
              className="ns-autosave"
              title="草稿保存在本机浏览器中，关闭页面后仍可恢复"
            >
              <Check size={11} aria-hidden="true" />
              草稿已自动保存
            </span>
          ) : null}
        </div>
        <div className="ns-starters" role="group" aria-label="起始建议">
          {starters.map((starter) => {
            const applied = appliedStarterText === starter.text
            return (
              <button
                key={starter.id}
                type="button"
                className="ns-starter"
                data-applied={applied ? 'true' : undefined}
                title={`填入输入框：${starter.text}`}
                onClick={() => applyStarter(starter)}
              >
                <Sparkles size={12} aria-hidden="true" />
                <span>{starter.text}</span>
              </button>
            )
          })}
        </div>
        <p className="ns-starters-status" role="status" aria-live="polite">
          {appliedStarterText ? '已填入输入框，可继续编辑后发送' : ''}
        </p>
      </section>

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

      {recentConversations.length ? (
        <section className="ns-recent" aria-label="继续最近对话">
          <div className="ns-recent-head">
            <h2 className="ns-section-title">继续最近对话</h2>
            <button
              type="button"
              className="ns-recent-all"
              title="打开快速切换查看全部会话"
              aria-label="查看全部会话"
              onClick={() => actions.setQuickSwitchOpen(true)}
            >
              查看全部
            </button>
          </div>
          <div className="ns-recent-list">
            {recentConversations.map((entry) => {
              const timeLabel = formatShortTime(entry.updatedAt)
              const metaCode = entry.projectCode || entry.code
              return (
                <button
                  key={entry.id}
                  type="button"
                  className="ns-recent-item"
                  title={entry.title}
                  aria-label={`继续会话：${entry.title}${metaCode ? ` · ${metaCode}` : ''}${
                    entry.branch ? ` · ${entry.branch}` : ''
                  }${entry.paused ? ' · 已暂停' : ''}${timeLabel ? ` · ${timeLabel}` : ''}`}
                  onClick={() => openRecentConversation(entry.id)}
                >
                  <span className="ns-recent-icon" aria-hidden="true">
                    <MessageSquare size={15} />
                  </span>
                  <span className="ns-recent-body">
                    <span className="ns-recent-title">{entry.title}</span>
                    {metaCode || entry.branch || (entry.projectName && entry.projectName !== metaCode) ? (
                      <span className="ns-recent-meta">
                        {metaCode ? <code>{metaCode}</code> : null}
                        {entry.branch ? (
                          <span className="ns-recent-branch">
                            <GitBranch size={11} aria-hidden="true" />
                            {entry.branch}
                          </span>
                        ) : null}
                        {entry.projectName && entry.projectName !== metaCode ? (
                          <span className="ns-recent-project">{entry.projectName}</span>
                        ) : null}
                      </span>
                    ) : null}
                  </span>
                  <span className="ns-recent-tail">
                    {entry.paused ? <span className="ns-state-tag">已暂停</span> : null}
                    {timeLabel ? <time dateTime={entry.updatedAt}>{timeLabel}</time> : null}
                  </span>
                </button>
              )
            })}
          </div>
        </section>
      ) : null}
    </section>
  )
}
