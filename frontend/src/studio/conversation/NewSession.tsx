import { useMemo, useRef, useState } from 'react'
import {
  Check,
  FolderGit2,
  GitBranch,
  LayoutGrid,
  Sparkles,
  Workflow,
} from 'lucide-react'
import type { StudioTargetKind } from '../../types'
import { useStudio, useStudioActions } from '../store'
import Composer, { type ComposerHandle } from './Composer'
import ChatSettingsMenu from './ChatSettingsMenu'
import {
  buildStarterPrompts,
  resolveSelectedProjects,
  type StarterPrompt,
} from './newSessionModel'
import './newSession.css'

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
  const projects = useStudio((state) => state.projects)
  const targets = useStudio((state) => state.targets)
  const draft = useStudio((state) => state.drafts[tabKey])
  const composerRef = useRef<ComposerHandle>(null)
  const [appliedStarter, setAppliedStarter] = useState<{ tabKey: string; text: string } | null>(
    null,
  )

  const availableStartActions = useMemo(() => {
    const kinds = new Set(targets.map((target) => target.kind))
    return START_ACTIONS.filter((action) => {
      if (action.key === 'agent') return kinds.has('agent')
      if (action.key === 'bot') return kinds.has('bot')
      if (action.key === 'team') return kinds.has('team')
      if (action.key === 'plan') return targets.length > 0
      return true
    })
  }, [targets])

  const draftProjectIds = draft?.projectIds
  const selectedProjects = useMemo(
    () => resolveSelectedProjects(draftProjectIds, projects),
    [draftProjectIds, projects],
  )
  const starters = useMemo(() => buildStarterPrompts(selectedProjects), [selectedProjects])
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

  return (
    <section className="new-thread conv-new" aria-label="新会话">
      <div className="conv-new-tools">
        <ChatSettingsMenu />
      </div>
      <div className="brand-art">
        <span aria-hidden="true">
          <svg width="22" height="22" viewBox="0 0 32 32" aria-hidden="true" fill="currentColor">
            <path d="M2 27V10l5-5h3l6 8 6-8h8v17l-5 5h-2V15l-7 9-7-9v12Z" />
          </svg>
        </span>
        <h1>从哪里开始？</h1>
        <p className="brand-sub">随心输入，@ 引用文件，/ 使用命令</p>
      </div>

      <Composer
        key={tabKey}
        ref={composerRef}
        activeTab={tabKey}
        projection={null}
        autoFocus
      />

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

      {availableStartActions.length > 0 || targets.length > 0 ? (
        <div className="quick-commands start-actions">
          {availableStartActions.map((action) => (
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
      ) : null}

    </section>
  )
}
