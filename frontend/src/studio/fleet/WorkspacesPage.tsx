import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import {
  ArrowLeft,
  Bot,
  Boxes,
  FolderGit2,
  FolderOpen,
  GitBranch,
  Globe,
  Loader2,
  Plus,
  RefreshCw,
  Trash2,
  Users,
  Workflow,
  Archive,
} from 'lucide-react'
import { PageDialog } from '../pages/ui'
import { useStudio, useStudioActions } from '../store'
import { formatRelativeTime } from '../types'
import { studioErrorText } from '../apiCore'
import { studioEventSource } from '../events'
import {
  CfEmpty,
  CfError,
  CfLoading,
  CfPill,
  CfSpinner,
  CfStat,
  type CfTone,
} from '../components/ui'
import BrowserDialog, { type FleetBrowserTarget } from './BrowserDialog'
import CreateWorkspaceDialog from './CreateWorkspaceDialog'
import {
  AddMemberDialog,
  ArchiveWorkspaceDialog,
  DeleteWorktreeDialog,
  NewBrowserDialog,
  NewWorktreeDialog,
  RemoveMemberDialog,
  type ProjectOption,
} from './WorkspaceDialogs'
import {
  closeBrowser,
  getWorkspace,
  listWorkspaces,
  type WorkspaceBrowser,
  type WorkspaceDetail,
  type WorkspaceMember,
  type WorkspaceSummary,
  type WorkspaceWorktree,
} from './fleetApi'

function sessionTone(state: string): CfTone {
  if (state === 'running') return 'ok'
  if (state === 'starting' || state === 'stopping') return 'info'
  if (state === 'failed') return 'danger'
  if (state === 'idle' || state === 'unknown') return 'warn'
  return 'muted'
}

function sessionStateLabel(state: string): string {
  switch (state) {
    case 'starting':
      return '启动中'
    case 'running':
      return '运行中'
    case 'idle':
      return '空闲'
    case 'stopping':
      return '停止中'
    case 'stopped':
      return '已停止'
    case 'exited':
      return '已退出'
    case 'failed':
      return '失败'
    case 'unknown':
      return '未知'
    default:
      return state || '未知'
  }
}

function runStateLabel(state: string): string {
  switch (state) {
    case 'open':
      return '待开始'
    case 'active':
      return '进行中'
    case 'paused':
      return '已暂停'
    case 'completed':
      return '已完成'
    case 'canceled':
      return '已取消'
    default:
      return state || '未知'
  }
}

export default function WorkspacesPage() {
  const actions = useStudioActions()
  const selectedId = useStudio((state) => state.fleetWorkspaceId)
  const projects = useStudio((state) => state.projects)
  const capabilities = useStudio((state) => state.capabilities)
  const workspacesEnabled = capabilities?.features?.workspaces !== false
  const [includeArchived, setIncludeArchived] = useState(false)
  const [workspaces, setWorkspaces] = useState<WorkspaceSummary[]>([])
  const [listLoading, setListLoading] = useState(true)
  const [listError, setListError] = useState<string | null>(null)
  const [refreshing, setRefreshing] = useState(false)
  const [detail, setDetail] = useState<WorkspaceDetail | null>(null)
  const [detailLoading, setDetailLoading] = useState(false)
  const [detailError, setDetailError] = useState<string | null>(null)

  const [createOpen, setCreateOpen] = useState(false)
  const [addMemberOpen, setAddMemberOpen] = useState(false)
  const [newWorktreeOpen, setNewWorktreeOpen] = useState(false)
  const [removeMemberTarget, setRemoveMemberTarget] = useState<WorkspaceMember | null>(null)
  const [deleteWorktreeTarget, setDeleteWorktreeTarget] = useState<WorkspaceWorktree | null>(null)
  const [archiveOpen, setArchiveOpen] = useState(false)
  const [newBrowserOpen, setNewBrowserOpen] = useState(false)
  const [browserTarget, setBrowserTarget] = useState<FleetBrowserTarget | null>(null)
  const [closeBrowserBusy, setCloseBrowserBusy] = useState<string | null>(null)
  const listSeq = useRef(0)
  const detailSeq = useRef(0)
  const selectedRef = useRef<string | null>(selectedId)
  selectedRef.current = selectedId

  const projectOptions: ProjectOption[] = useMemo(
    () =>
      projects.map((project) => ({
        id: project.id,
        code: project.code,
        name: project.name,
      })),
    [projects],
  )

  const loadList = useCallback(
    async (quiet = false) => {
      const seq = ++listSeq.current
      if (!quiet) setListLoading(true)
      try {
        const items = await listWorkspaces(includeArchived)
        if (seq !== listSeq.current) return
        setWorkspaces(items)
        setListError(null)
      } catch (caught) {
        if (seq !== listSeq.current) return
        setListError(studioErrorText(caught))
      } finally {
        if (seq === listSeq.current) setListLoading(false)
      }
    },
    [includeArchived],
  )

  const loadDetail = useCallback(async (workspaceId: string, quiet = false) => {
    const seq = ++detailSeq.current
    if (!quiet) setDetailLoading(true)
    try {
      const workspace = await getWorkspace(workspaceId)
      if (seq !== detailSeq.current || selectedRef.current !== workspaceId) return
      setDetail(workspace)
      setDetailError(null)
    } catch (caught) {
      if (seq !== detailSeq.current || selectedRef.current !== workspaceId) return
      setDetailError(studioErrorText(caught))
    } finally {
      if (seq === detailSeq.current) setDetailLoading(false)
    }
  }, [])

  const loadListRef = useRef(loadList)
  loadListRef.current = loadList
  const loadDetailRef = useRef(loadDetail)
  loadDetailRef.current = loadDetail

  useEffect(() => {
    void loadList(true)
  }, [loadList])

  useEffect(() => {
    detailSeq.current += 1
    if (!selectedId) {
      setDetail(null)
      setDetailLoading(false)
      setDetailError(null)
      return
    }
    setDetail(null)
    setDetailError(null)
    void loadDetail(selectedId)
  }, [selectedId, loadDetail])

  const refresh = useCallback(
    (quiet = true) => {
      setRefreshing(true)
      const id = selectedRef.current
      void Promise.all([
        loadListRef.current(quiet),
        id ? loadDetailRef.current(id, quiet) : Promise.resolve(),
      ]).finally(() => setRefreshing(false))
    },
    [],
  )

  // Throttled realtime refresh for workspace / agent / collab / browser events.
  useEffect(() => {
    let timer: number | null = null
    const schedule = () => {
      if (timer != null) window.clearTimeout(timer)
      timer = window.setTimeout(() => {
        timer = null
        refresh(true)
      }, 600)
    }
    const unsubscribe = studioEventSource.subscribe(() => schedule(), {
      types: [
        'studio.workspace.updated',
        'studio.fleet.updated',
        'studio.agent.session',
        'studio.agent.message',
        'studio.collab.run',
        'studio.collab.task',
        'studio.collab.dispatch',
        'studio.browser.session',
        'studio.browser.tab',
      ],
      onOpen: (reconnected) => {
        if (reconnected) schedule()
      },
      onResync: () => schedule(),
    })
    return () => {
      unsubscribe()
      if (timer != null) window.clearTimeout(timer)
    }
  }, [refresh])

  const handleDetailUpdated = (workspace: WorkspaceDetail) => {
    setDetail(workspace)
    setWorkspaces((current) => {
      const exists = current.some((item) => item.id === workspace.id)
      if (!exists) return current
      return current.map((item) =>
        item.id === workspace.id
          ? {
              ...item,
              name: workspace.name,
              version: workspace.version,
              archivedAt: workspace.archivedAt,
              updatedAt: workspace.updatedAt,
              memberCount: workspace.members.length,
              worktreeCount: workspace.worktrees.length,
              activeSessionCount: workspace.agentSessions.length,
              browserCount: workspace.browsers.length,
              runCount: workspace.collabRuns.length,
            }
          : item,
      )
    })
  }

  const handleRemovedMember = (workspace: WorkspaceDetail) => {
    setRemoveMemberTarget(null)
    handleDetailUpdated(workspace)
    actions.showToast('已移除成员', workspace.name, 'ok')
  }

  const closeWorkspaceBrowser = async (browser: WorkspaceBrowser) => {
    if (closeBrowserBusy) return
    setCloseBrowserBusy(browser.browserId)
    try {
      await closeBrowser(browser.browserId)
      actions.showToast('浏览器已关闭', browser.browserId, 'ok')
      if (selectedRef.current) void loadDetailRef.current(selectedRef.current, true)
      else refresh(true)
    } catch (caught) {
      actions.showToast('关闭浏览器失败', studioErrorText(caught), 'error')
    } finally {
      setCloseBrowserBusy(null)
    }
  }

  const openBrowser = (browser: WorkspaceBrowser, workspaceName: string, workspaceId: string) => {
    setBrowserTarget({
      browserId: browser.browserId,
      title: browser.title,
      url: browser.url,
      state: browser.state,
      tabCount: browser.tabCount,
      runtime: browser.runtime,
      runtimeVersion: browser.runtimeVersion,
      profileId: browser.profileId,
      projectId: browser.projectId,
      conversationId: browser.conversationId,
      workspaceId,
      workspaceName,
    })
  }

  const duplicateNames = useMemo(() => {
    const counts = new Map<string, number>()
    for (const item of workspaces) {
      const key = item.name.trim()
      counts.set(key, (counts.get(key) ?? 0) + 1)
    }
    const duplicates = new Set<string>()
    for (const [name, count] of counts) {
      if (count > 1) duplicates.add(name)
    }
    return duplicates
  }, [workspaces])

  const selectedSummary = workspaces.find((item) => item.id === selectedId) ?? null
  const selectedName = detail?.name ?? selectedSummary?.name ?? ''
  const selectedDuplicate = selectedName ? duplicateNames.has(selectedName.trim()) : false
  const selectedExchangeDir = detail?.exchangeDir ?? selectedSummary?.exchangeDir ?? ''

  const removeMemberForProject = (projectId: string): WorkspaceMember => {
    const existing = detail?.members.find((member) => member.projectId === projectId)
    if (existing) return existing
    const repo = detail?.repos.find((item) => item.projectId === projectId)
    return {
      projectId,
      projectCode: repo?.projectCode ?? projectId,
      projectName: repo?.projectName ?? projectId,
    }
  }

  return (
    <>
      <PageDialog className="preferences cf-preferences" title="工作区">
        <div className="modal-body">
          <div className="cf-page">
            <header className="cf-topbar">
              <button
                type="button"
                className="btn cf-back"
                onClick={actions.closePage}
                title="返回会话"
              >
                <ArrowLeft size={15} aria-hidden="true" />
                返回
              </button>
              <div className="cf-topbar-title">
                <h2>工作区</h2>
                <span className="cf-muted">
                  多仓库 / 多工作树 / Agent 会话 / 浏览器 / 协作 Run
                </span>
              </div>
              <div className="cf-topbar-actions">
                {refreshing ? <CfSpinner label="同步中" /> : null}
                <button
                  type="button"
                  className="btn"
                  onClick={() => actions.openPage('fleet')}
                >
                  <Boxes size={14} aria-hidden="true" />
                  Fleet
                </button>
                <button
                  type="button"
                  className="btn"
                  onClick={() => actions.openPage('spaces')}
                  title="旧版协作空间"
                >
                  协作空间
                </button>
                <button
                  type="button"
                  className="btn"
                  onClick={() => actions.openPage('orchestration')}
                  title="旧版编排"
                >
                  编排
                </button>
                <button
                  type="button"
                  className="btn primary"
                  onClick={() => setCreateOpen(true)}
                  disabled={!workspacesEnabled}
                  title={
                    workspacesEnabled
                      ? '创建多仓库工作区'
                      : '当前后端未启用工作区能力（capabilities.workspaces=false）'
                  }
                >
                  <Plus size={14} aria-hidden="true" />
                  新建工作区
                </button>
              </div>
            </header>

            <div className="cf-ws-layout">
              <aside className="cf-ws-side" aria-label="工作区列表">
                <div className="cf-ws-side-head">
                  <b>工作区列表</b>
                  <button
                    type="button"
                    className="icon"
                    aria-label="刷新工作区列表"
                    title="刷新"
                    onClick={() => refresh(true)}
                    disabled={refreshing}
                  >
                    <RefreshCw
                      size={14}
                      className={listLoading || refreshing ? 'page-spin' : undefined}
                      aria-hidden="true"
                    />
                  </button>
                </div>
                <label className="cf-check cf-ws-side-check">
                  <input
                    type="checkbox"
                    checked={includeArchived}
                    onChange={(event) => setIncludeArchived(event.target.checked)}
                  />
                  包含已归档
                </label>
                {listError ? <CfError message={listError} /> : null}
                {listLoading && workspaces.length === 0 ? (
                  <CfLoading label="加载工作区…" />
                ) : null}
                <div className="cf-ws-side-list">
                  {workspaces.map((workspace) => {
                    const duplicate = duplicateNames.has(workspace.name.trim())
                    return (
                      <button
                        key={workspace.id}
                        type="button"
                        className={`cf-ws-list-item ${selectedId === workspace.id ? 'is-active' : ''} ${duplicate ? 'is-duplicate' : ''}`}
                        aria-current={selectedId === workspace.id}
                        onClick={() => actions.openWorkspace(workspace.id)}
                      >
                        <span className="cf-ws-list-item-name">
                          <b className="cf-ellipsis">{workspace.name}</b>
                          {workspace.archivedAt ? <CfPill tone="muted">已归档</CfPill> : null}
                        </span>
                        <small className="cf-mono cf-muted">{workspace.id}</small>
                        {duplicate ? (
                          <small
                            className="cf-mono cf-muted cf-ws-list-item-dir"
                            title={workspace.exchangeDir}
                          >
                            目录 {workspace.exchangeDir || workspace.id}
                          </small>
                        ) : null}
                        <small className="cf-muted">
                          {workspace.memberCount} 仓库 · {workspace.worktreeCount} 工作树 ·{' '}
                          {workspace.activeSessionCount} 会话
                        </small>
                      </button>
                    )
                  })}
                  {!listLoading && workspaces.length === 0 && !listError ? (
                    <p className="cf-muted cf-pad">暂无工作区</p>
                  ) : null}
                </div>
              </aside>

              <main className="cf-ws-main cf-scroll">
                {!selectedId ? (
                  <div className="cf-ws-overview">
                    <div className="between cf-section-head">
                      <div>
                        <h3>全部工作区</h3>
                        <p className="cf-muted">
                          选择一个工作区查看成员、工作树、Agent 会话、浏览器与协作 Run。
                        </p>
                      </div>
                    </div>
                    {!workspacesEnabled ? (
                      <p className="cf-notice cf-notice--warn">
                        当前后端未启用工作区能力（capabilities.workspaces=false），部分操作不可用。
                      </p>
                    ) : null}
                    {listLoading && workspaces.length === 0 ? (
                      <CfLoading label="加载工作区…" />
                    ) : workspaces.length === 0 ? (
                      <CfEmpty
                        icon={<FolderGit2 size={26} aria-hidden="true" />}
                        title="还没有工作区"
                        description="创建一个多仓库工作区，为每个仓库绑定主工作树或新建受控工作树，然后为 Agent 分配独立工作树。"
                        action={
                          <button
                            type="button"
                            className="btn primary"
                            onClick={() => setCreateOpen(true)}
                            disabled={!workspacesEnabled}
                          >
                            <Plus size={14} aria-hidden="true" />
                            新建工作区
                          </button>
                        }
                      />
                    ) : (
                      <div className="cf-ws-overview-grid">
                        {workspaces.map((workspace) => (
                          <article key={workspace.id} className="cf-ws-overview-card">
                            <div className="between">
                              <b>{workspace.name}</b>
                              {workspace.archivedAt ? (
                                <CfPill tone="muted">已归档</CfPill>
                              ) : (
                                <CfPill tone="info">工作区</CfPill>
                              )}
                            </div>
                            <small className="cf-mono cf-muted">{workspace.id}</small>
                            {duplicateNames.has(workspace.name.trim()) ? (
                              <small
                                className="cf-mono cf-muted cf-ws-overview-dir"
                                title={workspace.exchangeDir}
                              >
                                目录 {workspace.exchangeDir || workspace.id}
                              </small>
                            ) : null}
                            <div className="cf-stats cf-stats--compact">
                              <CfStat label="仓库" value={workspace.memberCount} />
                              <CfStat label="工作树" value={workspace.worktreeCount} />
                              <CfStat label="会话" value={workspace.activeSessionCount} />
                              <CfStat label="Run" value={workspace.runCount} />
                            </div>
                            <div className="between">
                              <small className="cf-muted">
                                更新于 {workspace.updatedAt ? formatRelativeTime(workspace.updatedAt) : '—'}
                              </small>
                              <button
                                type="button"
                                className="btn cf-btn-sm"
                                onClick={() => actions.openWorkspace(workspace.id)}
                              >
                                <FolderOpen size={13} aria-hidden="true" />
                                打开
                              </button>
                            </div>
                          </article>
                        ))}
                      </div>
                    )}
                  </div>
                ) : (
                  <>
                    <div className="between cf-ws-detail-head">
                      <div className="stack">
                        <div className="cf-row-wrap">
                          <button
                            type="button"
                            className="btn cf-btn-sm"
                            onClick={() => actions.openWorkspace(null)}
                          >
                            <ArrowLeft size={13} aria-hidden="true" />
                            全部工作区
                          </button>
                          <h3>{detail?.name ?? selectedSummary?.name ?? selectedId}</h3>
                          {detail?.archivedAt || selectedSummary?.archivedAt ? (
                            <CfPill tone="muted">已归档</CfPill>
                          ) : (
                            <CfPill tone="info">工作区</CfPill>
                          )}
                          {detail ? <CfPill tone="muted">v{detail.version}</CfPill> : null}
                        </div>
                        <small className="cf-muted">
                          <span className="cf-mono">{selectedId}</span>
                          {selectedDuplicate && selectedExchangeDir ? (
                            <>
                              {' · 目录 '}
                              <span className="cf-mono cf-ws-detail-dir" title={selectedExchangeDir}>
                                {selectedExchangeDir}
                              </span>
                            </>
                          ) : null}
                          {detail?.updatedAt
                            ? ` · 更新于 ${formatRelativeTime(detail.updatedAt)}`
                            : ''}
                        </small>
                      </div>
                      <div className="cf-row-wrap">
                        <button
                          type="button"
                          className="btn cf-btn-sm"
                          onClick={() => refresh(true)}
                          disabled={refreshing}
                        >
                          <RefreshCw
                            size={13}
                            className={refreshing ? 'page-spin' : undefined}
                            aria-hidden="true"
                          />
                          刷新
                        </button>
                        {detail && !detail.archivedAt ? (
                          <button
                            type="button"
                            className="btn cf-btn-sm"
                            onClick={() => setArchiveOpen(true)}
                            disabled={!workspacesEnabled}
                          >
                            <Archive size={13} aria-hidden="true" />
                            归档
                          </button>
                        ) : null}
                      </div>
                    </div>

                    {detailLoading && !detail ? <CfLoading label="加载工作区详情…" /> : null}
                    {detailError && !detail ? (
                      <div className="cf-inline-alert" role="alert">
                        <CfError message={`加载工作区失败：${detailError}`} />
                        <button
                          type="button"
                          className="btn cf-btn-sm"
                          onClick={() => void loadDetail(selectedId)}
                        >
                          重试
                        </button>
                      </div>
                    ) : null}

                    {detail ? (
                      <div className="cf-ws-detail">
                        {detailError ? (
                          <p className="cf-notice cf-notice--warn">刷新失败：{detailError}（显示上次结果）</p>
                        ) : null}

                        <div className="cf-stats cf-stats--compact">
                          <CfStat label="仓库成员" value={detail.members.length || detail.repos.length} />
                          <CfStat label="受控工作树" value={detail.worktrees.length} />
                          <CfStat label="Agent 会话" value={detail.agentSessions.length} />
                          <CfStat label="浏览器" value={detail.browsers.length} />
                          <CfStat label="协作 Run" value={detail.collabRuns.length} />
                        </div>

                        <section className="cf-card">
                          <div className="cf-card-head">
                            <div className="stack">
                              <h4>交换目录与元数据</h4>
                              <small className="cf-muted">
                                创建于 {detail.createdAt || '—'}
                                {detail.exchangeParentDir ? ` · 父目录 ${detail.exchangeParentDir}` : ''}
                              </small>
                            </div>
                          </div>
                          <div className="cf-kv">
                            <span>交换目录</span>
                            <code className="cf-mono">{detail.exchangeDir || '—'}</code>
                          </div>
                        </section>

                        <section className="cf-card">
                          <div className="cf-card-head">
                            <div className="stack">
                              <h4>
                                <Users size={15} aria-hidden="true" /> 仓库成员与工作树
                              </h4>
                              <small className="cf-muted">一个仓库可拥有多个并发 Agent 工作树，互不覆盖。</small>
                            </div>
                            <div className="cf-row-wrap">
                              <button
                                type="button"
                                className="btn cf-btn-sm"
                                onClick={() => setAddMemberOpen(true)}
                                disabled={!workspacesEnabled || detail.archivedAt != null}
                              >
                                <Plus size={13} aria-hidden="true" />
                                添加成员
                              </button>
                              <button
                                type="button"
                                className="btn cf-btn-sm"
                                onClick={() => setNewWorktreeOpen(true)}
                                disabled={!workspacesEnabled || detail.archivedAt != null}
                              >
                                <Plus size={13} aria-hidden="true" />
                                新建工作树
                              </button>
                            </div>
                          </div>
                          {(detail.members.length === 0 && detail.repos.length === 0) ? (
                            <p className="cf-muted">暂无仓库成员。</p>
                          ) : (
                            <div className="cf-table-wrap">
                              <table className="cf-table">
                                <thead>
                                  <tr>
                                    <th>项目</th>
                                    <th>分支</th>
                                    <th>工作树路径</th>
                                    <th>类型</th>
                                    <th>操作</th>
                                  </tr>
                                </thead>
                                <tbody>
                                  {(detail.repos.length > 0
                                    ? detail.repos.map((repo) => ({
                                        projectId: repo.projectId,
                                        projectCode: repo.projectCode,
                                        projectName: repo.projectName,
                                        branch: repo.branch,
                                        worktreePath: repo.worktreePath,
                                        kind: repo.kind,
                                        worktreeId: repo.worktreeId,
                                      }))
                                    : detail.members.map((member) => ({
                                        projectId: member.projectId,
                                        projectCode: member.projectCode,
                                        projectName: member.projectName,
                                        branch: '',
                                        worktreePath: '',
                                        kind: 'member',
                                        worktreeId: null,
                                      }))
                                  ).map((row) => (
                                    <tr key={row.projectId}>
                                      <td>
                                        <b>{row.projectCode || row.projectId}</b>
                                        <br />
                                        <small className="cf-muted">{row.projectName}</small>
                                      </td>
                                      <td>
                                        {row.branch ? (
                                          <span className="cf-inline-icon">
                                            <GitBranch size={12} aria-hidden="true" />
                                            <code>{row.branch}</code>
                                          </span>
                                        ) : (
                                          '—'
                                        )}
                                      </td>
                                      <td>
                                        <code className="cf-break">{row.worktreePath || '—'}</code>
                                      </td>
                                      <td>
                                        <CfPill tone={row.kind === 'agent' ? 'info' : 'muted'}>
                                          {row.kind}
                                        </CfPill>
                                      </td>
                                      <td>
                                        <button
                                          type="button"
                                          className="btn cf-btn-sm"
                                          onClick={() =>
                                            setRemoveMemberTarget(removeMemberForProject(row.projectId))
                                          }
                                          disabled={!workspacesEnabled || detail.archivedAt != null}
                                        >
                                          <Trash2 size={12} aria-hidden="true" />
                                          移除成员
                                        </button>
                                      </td>
                                    </tr>
                                  ))}
                                </tbody>
                              </table>
                            </div>
                          )}
                        </section>

                        <section className="cf-card">
                          <div className="cf-card-head">
                            <div className="stack">
                              <h4>
                                <GitBranch size={15} aria-hidden="true" /> 受控工作树（{detail.worktrees.length}）
                              </h4>
                            </div>
                          </div>
                          {detail.worktrees.length === 0 ? (
                            <p className="cf-muted">暂无工作树记录。</p>
                          ) : (
                            <div className="cf-worktree-list">
                              {detail.worktrees.map((worktree) => (
                                <div key={worktree.id} className="cf-worktree-item">
                                  <div className="cf-worktree-main">
                                    <div className="cf-row-wrap">
                                      <b>{worktree.displayName || worktree.branch || worktree.id}</b>
                                      <CfPill tone={worktree.kind === 'agent' ? 'info' : 'muted'}>
                                        {worktree.kind}
                                      </CfPill>
                                      {worktree.removedAt ? (
                                        <CfPill tone="muted">已移除</CfPill>
                                      ) : null}
                                      <small className="cf-mono cf-muted">{worktree.id}</small>
                                    </div>
                                    <code className="cf-break">{worktree.path}</code>
                                    <small className="cf-muted">
                                      分支 {worktree.branch || 'HEAD'}
                                      {worktree.ownerSessionId ? ' · 所属会话 ' : ''}
                                      {worktree.ownerSessionId ? (
                                        <button
                                          type="button"
                                          className="cf-link-btn cf-mono"
                                          onClick={() =>
                                            actions.openAgentSession(worktree.ownerSessionId)
                                          }
                                        >
                                          {worktree.ownerSessionId}
                                        </button>
                                      ) : null}
                                      {worktree.baseCommit
                                        ? ` · 基线 ${worktree.baseCommit.slice(0, 8)}`
                                        : ''}
                                    </small>
                                  </div>
                                  <div className="cf-worktree-actions">
                                    <button
                                      type="button"
                                      className="btn cf-btn-sm"
                                      onClick={() => setDeleteWorktreeTarget(worktree)}
                                      disabled={
                                        !workspacesEnabled ||
                                        detail.archivedAt != null ||
                                        worktree.removedAt != null
                                      }
                                    >
                                      <Trash2 size={12} aria-hidden="true" />
                                      删除
                                    </button>
                                  </div>
                                </div>
                              ))}
                            </div>
                          )}
                        </section>

                        <div className="cf-ws-two-col">
                          <section className="cf-card">
                            <div className="cf-card-head">
                              <div className="stack">
                                <h4>
                                  <Bot size={15} aria-hidden="true" /> Agent 会话（{detail.agentSessions.length}）
                                </h4>
                              </div>
                              <button
                                type="button"
                                className="btn cf-btn-sm"
                                onClick={() => actions.openPage('agents')}
                              >
                                打开 Agents
                              </button>
                            </div>
                            {detail.agentSessions.length === 0 ? (
                              <p className="cf-muted">暂无绑定此工作区的 Agent 会话。</p>
                            ) : (
                              <div className="cf-mini-list">
                                {detail.agentSessions.map((session) => (
                                  <button
                                    key={session.id}
                                    type="button"
                                    className="cf-mini-row"
                                    onClick={() => actions.openAgentSession(session.id)}
                                  >
                                    <span className="cf-mini-main">
                                      <b className="cf-ellipsis">
                                        {session.title || session.agentId || session.id}
                                      </b>
                                      <small className="cf-muted">
                                        {session.agentId} · {session.mode === 'terminal' ? '终端' : 'Chat'}
                                        {session.model ? ` · ${session.model}` : ''}
                                      </small>
                                    </span>
                                    <CfPill tone={sessionTone(session.state)}>
                                      {sessionStateLabel(session.state)}
                                    </CfPill>
                                  </button>
                                ))}
                              </div>
                            )}
                          </section>

                          <section className="cf-card">
                            <div className="cf-card-head">
                              <div className="stack">
                                <h4>
                                  <Workflow size={15} aria-hidden="true" /> 协作 Run（{detail.collabRuns.length}）
                                </h4>
                              </div>
                              <button
                                type="button"
                                className="btn cf-btn-sm"
                                onClick={() => actions.openCollabRun(null)}
                              >
                                打开 Collab
                              </button>
                            </div>
                            {detail.collabRuns.length === 0 ? (
                              <p className="cf-muted">暂无关联此工作区的协作 Run。</p>
                            ) : (
                              <div className="cf-mini-list">
                                {detail.collabRuns.map((run) => (
                                  <button
                                    key={run.id}
                                    type="button"
                                    className="cf-mini-row"
                                    onClick={() => actions.openCollabRun(run.id)}
                                  >
                                    <span className="cf-mini-main">
                                      <b className="cf-ellipsis">{run.title || run.id}</b>
                                      <small className="cf-mono cf-muted">{run.id}</small>
                                    </span>
                                    <CfPill
                                      tone={
                                        run.state === 'active'
                                          ? 'ok'
                                          : run.state === 'paused'
                                            ? 'warn'
                                            : 'muted'
                                      }
                                    >
                                      {runStateLabel(run.state)}
                                    </CfPill>
                                  </button>
                                ))}
                              </div>
                            )}
                          </section>
                        </div>

                        <section className="cf-card">
                          <div className="cf-card-head">
                            <div className="stack">
                              <h4>
                                <Globe size={15} aria-hidden="true" /> 工作区浏览器（{detail.browsers.length}）
                              </h4>
                              <small className="cf-muted">
                                浏览器会话作用域绑定到当前工作区，Agent 与操作员可共用。
                              </small>
                            </div>
                            <button
                              type="button"
                              className="btn cf-btn-sm"
                              onClick={() => setNewBrowserOpen(true)}
                              disabled={!workspacesEnabled || detail.archivedAt != null}
                            >
                              <Plus size={13} aria-hidden="true" />
                              新建浏览器
                            </button>
                          </div>
                          {detail.browsers.length === 0 ? (
                            <p className="cf-muted">暂无工作区浏览器会话。</p>
                          ) : (
                            <div className="cf-mini-list">
                              {detail.browsers.map((browser) => (
                                <div key={browser.browserId} className="cf-browser-row">
                                  <span className="cf-mini-main">
                                    <b className="cf-ellipsis">
                                      {browser.title || browser.url || browser.browserId}
                                    </b>
                                    <small className="cf-mono cf-muted cf-break">
                                      {browser.url || 'about:blank'}
                                    </small>
                                    <small className="cf-muted">
                                      {browser.browserId} ·{' '}
                                      {browser.runtime === 'managed' ? '托管 Chromium' : '外部/系统浏览器'}
                                      {browser.tabCount ? ` · ${browser.tabCount} 标签` : ''}
                                      {' · '}
                                      {browser.state === 'open' ? '打开中' : browser.state || '未知'}
                                    </small>
                                  </span>
                                  <div className="cf-row-wrap">
                                    <button
                                      type="button"
                                      className="btn cf-btn-sm"
                                      onClick={() => openBrowser(browser, detail.name, detail.id)}
                                    >
                                      打开
                                    </button>
                                    <button
                                      type="button"
                                      className="btn cf-btn-sm"
                                      onClick={() => void closeWorkspaceBrowser(browser)}
                                      disabled={
                                        !workspacesEnabled ||
                                        closeBrowserBusy === browser.browserId ||
                                        browser.state !== 'open'
                                      }
                                    >
                                      {closeBrowserBusy === browser.browserId ? (
                                        <Loader2
                                          size={12}
                                          className="page-spin"
                                          aria-hidden="true"
                                        />
                                      ) : (
                                        <Trash2 size={12} aria-hidden="true" />
                                      )}
                                      关闭
                                    </button>
                                  </div>
                                </div>
                              ))}
                            </div>
                          )}
                        </section>
                      </div>
                    ) : null}
                  </>
                )}
              </main>
            </div>
          </div>
        </div>
      </PageDialog>

      {createOpen ? (
        <CreateWorkspaceDialog
          existing={workspaces}
          onOpenExisting={(workspaceId) => {
            setCreateOpen(false)
            actions.openWorkspace(workspaceId)
          }}
          onClose={() => setCreateOpen(false)}
          onCreated={(workspace) => {
            setCreateOpen(false)
            setIncludeArchived(false)
            void loadList(true)
            actions.openWorkspace(workspace.id)
          }}
        />
      ) : null}
      {addMemberOpen && detail ? (
        <AddMemberDialog
          workspace={detail}
          projects={projectOptions}
          onClose={() => setAddMemberOpen(false)}
          onDone={(workspace) => {
            setAddMemberOpen(false)
            handleDetailUpdated(workspace)
            void loadList(true)
            actions.showToast('已添加成员', workspace.name, 'ok')
          }}
        />
      ) : null}
      {newWorktreeOpen && detail ? (
        <NewWorktreeDialog
          workspace={detail}
          projects={projectOptions}
          onClose={() => setNewWorktreeOpen(false)}
          onDone={() => {
            setNewWorktreeOpen(false)
            actions.showToast('工作树已创建', detail.name, 'ok')
            void loadDetail(detail.id, true)
          }}
        />
      ) : null}
      {removeMemberTarget && detail ? (
        <RemoveMemberDialog
          workspace={detail}
          member={removeMemberTarget}
          onClose={() => setRemoveMemberTarget(null)}
          onDone={handleRemovedMember}
        />
      ) : null}
      {deleteWorktreeTarget && detail ? (
        <DeleteWorktreeDialog
          workspace={detail}
          worktree={deleteWorktreeTarget}
          onClose={() => setDeleteWorktreeTarget(null)}
          onDone={() => {
            setDeleteWorktreeTarget(null)
            actions.showToast('工作树已删除', detail.name, 'ok')
            void loadDetail(detail.id, true)
          }}
        />
      ) : null}
      {archiveOpen && detail ? (
        <ArchiveWorkspaceDialog
          workspace={detail}
          nameConflict={selectedDuplicate}
          onClose={() => setArchiveOpen(false)}
          onDone={(workspace) => {
            setArchiveOpen(false)
            handleDetailUpdated(workspace)
            void loadList(true)
            actions.showToast('工作区已归档', `${workspace.name} · ${workspace.id}`, 'ok')
          }}
        />
      ) : null}
      {newBrowserOpen && detail ? (
        <NewBrowserDialog
          workspace={detail}
          onClose={() => setNewBrowserOpen(false)}
          onCreated={(browser) => {
            setNewBrowserOpen(false)
            void loadDetail(detail.id, true)
            openBrowser(browser, detail.name, detail.id)
          }}
        />
      ) : null}
      {browserTarget ? (
        <BrowserDialog
          browser={browserTarget}
          onClose={() => setBrowserTarget(null)}
          onBrowserClosed={() => {
            if (selectedRef.current) void loadDetailRef.current(selectedRef.current, true)
            else refresh(true)
          }}
        />
      ) : null}
    </>
  )
}
