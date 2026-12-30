import { useMemo, useSyncExternalStore } from 'react'
import { FilePenLine, Folder, Funnel, GitBranch, Inbox, Moon, Shield, Sun, X } from 'lucide-react'
import { useStudio, useStudioActions, useStudioStore } from '../store'
import { rootKindLabel } from '../ide/editorBuffers'
import { isDraftKey, type StudioFontScale } from '../types'
import { collectPending, pendingTotal } from './pending'
import { modLabel, preserveComposerFocus, resolveScope } from './utils'
import HostResources from './HostResources'

const STUDIO_VERSION = '0.2.0'

const FONT_SCALE_ORDER: StudioFontScale[] = ['compact', 'standard', 'large']
const FONT_SCALE_LABEL: Record<StudioFontScale, string> = {
  compact: '小',
  standard: '标准',
  large: '大',
}

export default function StatusBar() {
  const { editorBuffers } = useStudioStore()
  const dirtyCount = useSyncExternalStore(editorBuffers.subscribe, editorBuffers.getDirtyCount)
  const activeTab = useStudio((state) => state.activeTab)
  const projections = useStudio((state) => state.projections)
  const conversations = useStudio((state) => state.conversations)
  const drafts = useStudio((state) => state.drafts)
  const projects = useStudio((state) => state.projects)
  const spaces = useStudio((state) => state.spaces)
  const projectFilter = useStudio((state) => state.activeProjectFilter)
  const online = useStudio((state) => state.online)
  const theme = useStudio((state) => state.theme)
  const fontScale = useStudio((state) => state.fontScale)
  const pendingToolCalls = useStudio((state) => state.pendingToolCalls)
  const actions = useStudioActions()

  const pendingCount = useMemo(
    () =>
      pendingTotal(collectPending(projections, conversations), pendingToolCalls.length),
    [projections, conversations, pendingToolCalls],
  )

  const projection = activeTab && !isDraftKey(activeTab) ? projections[activeTab] ?? null : null
  const scope = useMemo(
    () =>
      resolveScope({
        activeTab,
        projections,
        drafts,
        conversations,
        projects,
        spaces,
      }),
    [activeTab, projections, drafts, conversations, projects, spaces],
  )
  const operationProjectLabel = useMemo(
    () =>
      scope.projectIds
        .map((id) => {
          const project = projects.find((item) => item.id === id)
          return project?.code || project?.name || id
        })
        .filter(Boolean)
        .join(' + ') || '未选择',
    [scope.projectIds, projects],
  )

  const workspace = useMemo(() => {
    if (!projection) return null
    const checkouts = projection.studio?.checkouts
    if (checkouts) {
      const rows = scope.projectIds.flatMap((id) => {
        const location = checkouts.find((item) => item.projectId === id)
        if (!location) return []
        const code = projection.members.find((member) => member.projectId === id)?.projectCode ?? id
        const branch = location.branch || rootKindLabel(location.rootKind)
        return [{ code, branch, title: [code, rootKindLabel(location.rootKind), location.branch].filter(Boolean).join(' · ') }]
      })
      const first = rows[0]
      if (!first) return null
      return {
        label: rows.length === 1 ? first.branch : rows.map((row) => `${row.code} · ${row.branch}`).join(' / '),
        projectCode: rows.length === 1 ? first.code : null,
        detail: true,
        title: rows.map((row) => row.title).join('\n'),
      }
    }
    const activeIds = new Set(projection.activeAttemptIds)
    const attempt =
      projection.attempts.find((item) => activeIds.has(item.id)) ??
      projection.attempts[projection.attempts.length - 1] ??
      null
    const binding =
      projection.bindings.find((item) => item.state === 'active' && (item.branch || item.worktreePath)) ??
      projection.bindings.find((item) => item.branch || item.worktreePath) ??
      null
    const projectId = binding?.projectId ?? projection.conversation.primaryProjectId ?? projection.members[0]?.projectId ?? null
    const project = projectId ? projects.find((item) => item.id === projectId) ?? null : null
    const projectCode =
      projection.members.find((member) => member.projectId === projectId)?.projectCode ??
      project?.code ??
      projection.members[0]?.projectCode ??
      null
    const branch = binding?.branch || null
    const worktree = binding?.worktreePath || attempt?.worktree || null
    let label: string | null = branch
    if (!label && worktree) {
      const parts = worktree.replace(/[\\/]+$/, '').split(/[\\/]/)
      label = parts[parts.length - 1] || worktree
    }
    const title = [
      projection.conversation.title || '会话',
      branch ? `分支 ${branch}` : '',
      worktree ? `工作树 ${worktree}` : '',
    ]
      .filter(Boolean)
      .join(' · ')
    return {
      label: label || '本地工作区',
      projectCode,
      detail: Boolean(branch || worktree),
      title,
    }
  }, [projection, projects, scope.projectIds])

  const access = useMemo(() => {
    if (!projection) return null
    const permissions = projection.studio?.permissions ?? []
    if (projection.capabilities.canEdit === false) {
      return { label: '会话只读', title: projection.capabilities.reason || '当前会话为只读' }
    }
    if (!permissions.length) return null
    const rows = permissions.map((permission) => {
      const code = projects.find((project) => project.id === permission.projectId)?.code ?? permission.projectId
      const label = `${code} · ${permission.access === 'write' ? '限定写入' : '只读'}`
      const title = [label, permission.allowedPaths.join('、'), permission.reason].filter(Boolean).join(' · ')
      return { label, title }
    })
    return {
      label: permissions.every((permission) => permission.access === 'read')
        ? '工程任务 · 只读'
        : '工程授权 · ' + rows.map((row) => row.label).join(' / '),
      title: '工程方案的写入授权范围\n' + rows.map((row) => row.title).join('\n'),
    }
  }, [projection, projects])

  const light = theme === 'light'

  return (
    <footer id="status">
      <div className="row">
        <HostResources />
        <span
          className="local-note studio-operation"
          title={`当前操作项目：${operationProjectLabel}`}
          data-operation-project={operationProjectLabel}
        >
          <Folder size={13} aria-hidden="true" />
          <span>操作项目</span>
          <small className="ellipsis">{operationProjectLabel}</small>
        </span>
        {projectFilter ? (
          <button
            type="button"
            className="studio-filter"
            title={`仅筛选会话列表 · ${projectFilter}；不改变操作项目，点击清除`}
            aria-label={`清除会话筛选 · ${projectFilter}`}
            data-conversation-filter={projectFilter}
            onClick={() => actions.setProjectFilter(null)}
          >
            <Funnel size={12} aria-hidden="true" />
            <span>会话筛选</span>
            <b className="ellipsis">{projectFilter}</b>
            <X size={12} aria-hidden="true" />
          </button>
        ) : (
          <span
            className="local-note studio-filter is-idle"
            title="当前显示全部项目的会话"
            data-conversation-filter="全部"
          >
            <Funnel size={12} aria-hidden="true" />
            <span>会话筛选</span>
            <small>全部</small>
          </span>
        )}
        {workspace && workspace.detail ? (
          <span className="studio-tree" title={workspace.title}>
            <GitBranch size={13} aria-hidden="true" />
            <span className="mono ellipsis">{workspace.label}</span>
            {workspace.projectCode ? <small>{workspace.projectCode}</small> : null}
          </span>
        ) : null}
        {access ? (
          <span className="local-note scope" title={access.title}>
            <Shield size={13} aria-hidden="true" />
            <span className="ellipsis">{access.label}</span>
          </span>
        ) : null}
      </div>
      <div className="row">
        <span
          className="local-note studio-online"
          data-online={online ? 'true' : 'false'}
          title={online ? '实时事件流已连接' : '实时事件流已断开，正在重连'}
        >
          <span className="studio-status-dot" aria-hidden="true" />
          {online ? '在线' : '离线'}
        </span>
        {dirtyCount > 0 ? (
          <button
            type="button"
            className="studio-unsaved"
            aria-label={`查看 ${dirtyCount} 个未保存的文件`}
            title={`查看未保存的文件 · ${modLabel('K')}`}
            onMouseDown={preserveComposerFocus}
            onClick={() => actions.setQuickSwitchOpen(true)}
          >
            <FilePenLine size={13} aria-hidden="true" />
            未保存 <b>{dirtyCount}</b>
          </button>
        ) : null}
        <button
          type="button"
          className="studio-pending"
          title={`待处理事项 · ${pendingCount} · ${modLabel('I')}`}
          aria-label={`待处理事项 · ${pendingCount}`}
          onMouseDown={preserveComposerFocus}
          onClick={() => actions.setPendingOpen(true)}
        >
          <Inbox size={13} aria-hidden="true" />
          待处理
          {pendingCount > 0 ? <b> {pendingCount}</b> : null}
        </button>
        <button
          type="button"
          className="studio-theme"
          title={light ? '切换至深色主题' : '切换至浅色主题'}
          onClick={actions.toggleTheme}
        >
          {light ? <Moon size={13} aria-hidden="true" /> : <Sun size={13} aria-hidden="true" />}
          {light ? '浅色' : '深色'}
        </button>
        <button
          type="button"
          className="studio-font"
          title={`切换对话字号，当前为${FONT_SCALE_LABEL[fontScale]}`}
          onClick={() =>
            actions.setFontScale(
              FONT_SCALE_ORDER[(FONT_SCALE_ORDER.indexOf(fontScale) + 1) % FONT_SCALE_ORDER.length] ??
                'standard',
            )
          }
        >
          对话字号 · {FONT_SCALE_LABEL[fontScale]}
        </button>
        <small className="studio-version" title="Matrix Studio · Matrix Agent">
          v{STUDIO_VERSION}
        </small>
      </div>
    </footer>
  )
}
