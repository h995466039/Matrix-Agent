import { useMemo, useRef, useState } from 'react'
import {
  Bug,
  CodeXml,
  FolderGit2,
  GitCompare,
  LayoutGrid,
  ListChecks,
  MessageCircle,
  Network,
  Workflow,
} from 'lucide-react'
import type { StudioTargetKind } from '../../types'
import { useStudio, useStudioActions, useStudioStore } from '../store'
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

const STARTER_ACTIONS = {
  'inspect-changes': { icon: GitCompare, label: '检查改动与风险', emptyIcon: Bug, emptyLabel: '排查报错' },
  'map-entry-points': { icon: Network, label: '梳理调用关系', emptyIcon: CodeXml, emptyLabel: '解释代码' },
  'plan-tests': { icon: ListChecks, label: '制定实施计划', emptyIcon: ListChecks, emptyLabel: '拆解需求' },
}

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
  const store = useStudioStore()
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
    draft?.body?.split('\n').at(-1) === appliedStarter.text &&
    starters.some((starter) => starter.text === appliedStarter.text)
      ? appliedStarter.text
      : null
  const hasDraftContent = Boolean(
    draft && ((draft.body ?? '').trim().length > 0 || (draft.attachments?.length ?? 0) > 0),
  )

  const hasProject = selectedProjects.length > 0
  const multiple = selectedProjects.length > 1
  const WorkspaceIcon = multiple ? Workflow : hasProject ? FolderGit2 : MessageCircle
  const selectedNames = selectedProjects.map((project) => project.name || project.code).join('、')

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
          <WorkspaceIcon size={21} />
        </span>
        <h1>{hasDraftContent ? (multiple ? '跨项目会话' : '新会话') : '从哪里开始？'}</h1>
        <p className="brand-sub" title={selectedNames || undefined}>
          {hasProject ? selectedNames : projects.length === 0 ? (
            '直接开始对话，或添加本机仓库一起开发'
          ) : (
            <>按 <kbd>@</kbd> 引用文件，按 <kbd>/</kbd> 使用命令</>
          )}
        </p>
      </div>

      <Composer
        key={tabKey}
        ref={composerRef}
        activeTab={tabKey}
        projection={null}
        autoFocus
      />

      <section className="ns-context" aria-label="起始建议">
        <div className="ns-starters" role="group" aria-label="起始建议" hidden={hasDraftContent}>
          {starters.map((starter) => {
            const action = STARTER_ACTIONS[starter.id]
            const Icon = hasProject ? action.icon : action.emptyIcon
            return (
              <button
                key={starter.id}
                type="button"
                className="ns-starter"
                aria-label={starter.text}
                title={`填入输入框：${starter.text}`}
                onClick={() => applyStarter(starter)}
              >
                <Icon size={15} aria-hidden="true" />
                <span>{hasProject ? action.label : action.emptyLabel}</span>
              </button>
            )
          })}
        </div>
        <p className="ns-starters-status" role="status" aria-live="polite">
          {appliedStarterText ? '已填入输入框，可继续编辑后发送' : ''}
        </p>
      </section>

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
          onClick={() => {
            const selectedProjectIds = draft?.projectIds ?? []
            store.workflowDraft = {
              goal: draft?.body ?? '',
              scopeMode: selectedProjectIds.length ? 'selected' : 'all',
              selectedProjectIds,
            }
            actions.openPage('orchestration')
          }}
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
