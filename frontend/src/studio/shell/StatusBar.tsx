import { useMemo } from 'react'
import { Folder, GitBranch, Inbox, Moon, Shield, Sun } from 'lucide-react'
import { useStudio, useStudioActions } from '../store'
import { isDraftKey } from '../types'
import { collectPending, pendingTotal } from './pending'
import { modLabel } from './utils'

const STUDIO_VERSION = '0.1.0'

export default function StatusBar() {
  const activeTab = useStudio((state) => state.activeTab)
  const projections = useStudio((state) => state.projections)
  const conversations = useStudio((state) => state.conversations)
  const drafts = useStudio((state) => state.drafts)
  const projects = useStudio((state) => state.projects)
  const online = useStudio((state) => state.online)
  const theme = useStudio((state) => state.theme)
  const fontScale = useStudio((state) => state.fontScale)
  const actions = useStudioActions()

  const pendingCount = useMemo(
    () => pendingTotal(collectPending(projections, conversations)),
    [projections, conversations],
  )

  const projection = activeTab && !isDraftKey(activeTab) ? projections[activeTab] ?? null : null
  const draft = activeTab && isDraftKey(activeTab) ? drafts[activeTab] ?? null : null

  const workspace = useMemo(() => {
    if (!projection) return null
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
  }, [projection, projects])

  const access = useMemo(() => {
    if (draft) {
      const names = draft.projectIds
        .map((id) => projects.find((project) => project.id === id)?.name || '')
        .filter((name): name is string => Boolean(name))
      if (!names.length) return null
      const joined = names.join(' × ')
      return { label: joined, title: `草稿范围：${joined}` }
    }
    if (!projection) return null
    const permissions = projection.studio?.permissions ?? []
    const write = permissions.find((permission) => permission.access === 'write')
    const first = permissions[0]
    if (projection.capabilities.canEdit === false) {
      return { label: '只读', title: projection.capabilities.reason || '当前会话为只读' }
    }
    if (write) {
      const paths = write.allowedPaths.length ? `：${write.allowedPaths.join('、')}` : ''
      return {
        label: '项目可写',
        title: write.reason ? `${write.reason}${paths}` : `允许写入所选项目${paths}`,
      }
    }
    if (first) return { label: '只读范围', title: first.reason || '只读调查；写入需审阅并授权方案' }
    return null
  }, [draft, projection, projects])

  const light = theme === 'light'

  return (
    <footer id="status">
      <div className="row">
        {workspace && workspace.detail ? (
          <span className="row studio-tree" title={workspace.title}>
            <GitBranch size={13} aria-hidden="true" />
            <span className="mono ellipsis">{workspace.label}</span>
            {workspace.projectCode ? <small>{workspace.projectCode}</small> : null}
          </span>
        ) : (
          <span className="local-note" title={workspace?.title || '当前会话尚未绑定工作树'}>
            <Folder size={13} aria-hidden="true" />
            本地工作区
            {workspace?.projectCode ? <small>{workspace.projectCode}</small> : null}
          </span>
        )}
        {access ? (
          <span className="local-note scope" title={access.title}>
            <Shield size={13} aria-hidden="true" />
            {access.label}
          </span>
        ) : null}
        {fontScale === 'large' ? (
          <span className="local-note scope" title="当前使用大字号">
            大字号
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
        <button
          type="button"
          title={`待处理事项 · ${modLabel('I')}`}
          onClick={() => actions.setPendingOpen(true)}
        >
          <Inbox size={13} aria-hidden="true" />
          待处理
          {pendingCount > 0 ? <b> {pendingCount}</b> : null}
        </button>
        <button
          type="button"
          title={light ? '切换至深色主题' : '切换至白色主题'}
          onClick={actions.toggleTheme}
        >
          {light ? <Moon size={13} aria-hidden="true" /> : <Sun size={13} aria-hidden="true" />}
          {light ? '浅色' : '深色'}
        </button>
        <button
          type="button"
          title={`字号：${fontScale === 'large' ? '大' : '标准'}（点击切换）`}
          onClick={() => actions.setFontScale(fontScale === 'large' ? 'standard' : 'large')}
        >
          {fontScale === 'large' ? '大字号' : '标准字号'}
        </button>
        <small className="studio-version" title="Matrix Studio · Matrix Agent">
          v{STUDIO_VERSION}
        </small>
      </div>
    </footer>
  )
}
