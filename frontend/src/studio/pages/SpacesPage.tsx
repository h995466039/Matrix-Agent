import { useCallback, useEffect, useMemo, useState, type FormEvent } from 'react'
import {
  ArrowLeft,
  Boxes,
  ChevronDown,
  FolderGit2,
  FolderOpen,
  GitBranch,
  Link2,
  Loader2,
  Plus,
  RefreshCw,
  Unlink,
  Users,
  X,
} from 'lucide-react'
import {
  bindStudioConversationSpace,
  createStudioSpaceP1,
  listLegacySpaces,
  listStudioSpacesP1,
  type P1CreateSpaceBody,
  type P1LegacySpace,
  type P1SpaceMember,
  type P1StudioSpace,
} from '../../features/studio/p1/p1Api'
import { useActiveProjection, useStudio, useStudioActions } from '../store'
import { errorText, isDraftKey, targetKeyOf } from '../types'
import { LoadingLine, PageDialog, Pill, useIdempotencyKey } from './ui'

const EXCHANGE_DIR_KEY = ['relay', 'studio', 'p1', 'exchangeParentDir'].join('.')

function readStoredDir(): string {
  try {
    return window.localStorage.getItem(EXCHANGE_DIR_KEY) ?? ''
  } catch {
    return ''
  }
}

function storeDir(value: string): void {
  try {
    const trimmed = value.trim()
    if (trimmed) window.localStorage.setItem(EXCHANGE_DIR_KEY, trimmed)
  } catch {
    // storage unavailable
  }
}

type TreeMode = 'base' | 'space'

export default function SpacesPage() {
  const actions = useStudioActions()
  const projects = useStudio((s) => s.projects)
  const targets = useStudio((s) => s.targets)
  const legacyFromStore = useStudio((s) => s.spaces)
  const capabilities = useStudio((s) => s.capabilities)
  const activeTab = useStudio((s) => s.activeTab)
  const projection = useActiveProjection()
  const conversationId = activeTab && !isDraftKey(activeTab) ? activeTab : null
  const boundSpaceId = projection?.conversation.spaceId ?? null
  const canBind = capabilities?.features?.spaceBinding !== false

  const [spaces, setSpaces] = useState<P1StudioSpace[]>([])
  const [loading, setLoading] = useState(true)
  const [loadError, setLoadError] = useState('')
  const [selectedId, setSelectedId] = useState<string | null>(null)
  const [view, setView] = useState<'detail' | 'create'>('detail')
  const [legacySpaces, setLegacySpaces] = useState<P1LegacySpace[]>([])

  const [name, setName] = useState('')
  const [exchangeParentDir, setExchangeParentDir] = useState(readStoredDir)
  const [selectedProjectIds, setSelectedProjectIds] = useState<string[]>([])
  const [targetByProject, setTargetByProject] = useState<Record<string, string>>({})
  const [treeByProject, setTreeByProject] = useState<Record<string, TreeMode>>({})
  const [createBusy, setCreateBusy] = useState(false)
  const [createError, setCreateError] = useState('')
  const keys = useIdempotencyKey('p1-space')

  const [bindBusy, setBindBusy] = useState('')
  const [bindError, setBindError] = useState('')
  const bindKeys = useIdempotencyKey('space-bind')

  const loadSpaces = useCallback(
    async (quiet = false) => {
      if (!quiet) setLoading(true)
      try {
        const result = await listStudioSpacesP1()
        setSpaces(Array.isArray(result.items) ? result.items : [])
        setLoadError('')
      } catch (caught) {
        const message = errorText(caught)
        setLoadError(message)
        if (!quiet) actions.showToast('加载协作空间失败', message, 'error')
      } finally {
        if (!quiet) setLoading(false)
      }
    },
    [actions],
  )

  useEffect(() => {
    void loadSpaces()
    void actions.refreshProjects()
    void actions.refreshTargets()
    let cancelled = false
    listLegacySpaces()
      .then((result) => {
        if (!cancelled) setLegacySpaces(Array.isArray(result.items) ? result.items : [])
      })
      .catch(() => {
        // Legacy fallback uses bootstrap spaces from the store.
      })
    return () => {
      cancelled = true
    }
  }, [loadSpaces, actions])

  const legacyList = useMemo(() => {
    const map = new Map<string, P1LegacySpace>()
    for (const space of legacyFromStore) {
      map.set(space.id, {
        id: space.id,
        name: space.name,
        projectIds: space.projectIds,
      })
    }
    for (const space of legacySpaces) map.set(space.id, space)
    return [...map.values()]
  }, [legacyFromStore, legacySpaces])

  const usableTargets = useMemo(() => {
    const bases = targets.filter((target) => target.kind === 'agent' || target.kind === 'engine')
    const free = bases.filter((target) => !target.reason)
    const list = free.length > 0 ? free : bases
    return list.toSorted((a, b) => {
      if (a.kind === b.kind) return a.name.localeCompare(b.name)
      return a.kind === 'agent' ? -1 : 1
    })
  }, [targets])

  const defaultTargetKey = usableTargets.length > 0 ? targetKeyOf(usableTargets[0]) : ''

  const selected = useMemo(
    () => spaces.find((space) => space.id === selectedId) ?? spaces[0] ?? null,
    [spaces, selectedId],
  )

  const boundSpaceName = boundSpaceId
    ? spaces.find((space) => space.id === boundSpaceId)?.name ??
      legacyList.find((space) => space.id === boundSpaceId)?.name ??
      boundSpaceId
    : null

  const derivedExchange = useMemo(() => {
    const parent = exchangeParentDir.trim().replace(/[\\/]+$/, '')
    if (!parent) return '父目录 / <空间 ID> / exchange'
    const separator = parent.includes('\\') ? '\\' : '/'
    return `${parent}${separator}<空间 ID>${separator}exchange`
  }, [exchangeParentDir])

  const openCreate = () => {
    setSelectedProjectIds([])
    setTargetByProject({})
    setTreeByProject({})
    setName('')
    setCreateError('')
    setBindError('')
    setExchangeParentDir((current) => current.trim() || spaces[0]?.exchangeParentDir || '')
    setView('create')
  }

  const toggleProject = (projectId: string, checked: boolean) => {
    setSelectedProjectIds((current) =>
      checked
        ? current.includes(projectId)
          ? current
          : [...current, projectId]
        : current.filter((id) => id !== projectId),
    )
    if (checked) {
      setTargetByProject((current) =>
        current[projectId] || !defaultTargetKey ? current : { ...current, [projectId]: defaultTargetKey },
      )
      setTreeByProject((current) =>
        current[projectId] ? current : { ...current, [projectId]: 'space' },
      )
    }
  }

  async function submitCreate(event: FormEvent<HTMLFormElement>) {
    event.preventDefault()
    if (createBusy) return
    const nameValue = name.trim()
    const dirValue = exchangeParentDir.trim()
    if (!nameValue) {
      setCreateError('请填写空间名称。')
      return
    }
    if (!dirValue) {
      setCreateError('请填写交换父目录（本机绝对路径）。')
      return
    }
    const chosen = projects.filter((project) => selectedProjectIds.includes(project.id))
    if (chosen.length === 0) {
      setCreateError('至少选择一个项目作为空间成员。')
      return
    }
    const members: P1SpaceMember[] = []
    for (const project of chosen) {
      const key = targetByProject[project.id] ?? defaultTargetKey
      const target = usableTargets.find((item) => targetKeyOf(item) === key)
      if (!target) {
        setCreateError(`项目 ${project.code || project.name} 没有可用的启用目标。`)
        return
      }
      members.push({
        projectId: project.id,
        target: { kind: target.kind, id: target.id, version: target.version },
        treeMode: treeByProject[project.id] === 'base' ? 'base' : 'space',
      })
    }
    const body: P1CreateSpaceBody = { name: nameValue, exchangeParentDir: dirValue, members }
    setCreateBusy(true)
    setCreateError('')
    try {
      const result = await createStudioSpaceP1(body, keys.keyFor(JSON.stringify(body)))
      keys.reset()
      const item = result.item
      setSpaces((current) => [item, ...current.filter((space) => space.id !== item.id)])
      storeDir(dirValue)
      await actions.refreshProjects()
      setSelectedId(item.id)
      setView('detail')
      actions.showToast('协作空间已创建', `${item.name} · ${item.exchangeDir}`, 'ok')
    } catch (caught) {
      const message = errorText(caught)
      setCreateError(message)
      actions.showToast('创建空间失败', message, 'error')
    } finally {
      setCreateBusy(false)
    }
  }

  async function bindSpace(space: P1StudioSpace | null) {
    if (bindBusy) return
    if (!conversationId) {
      setBindError('当前没有活动会话，请先打开或新建一个会话。')
      return
    }
    setBindBusy(space ? space.id : 'unbind')
    setBindError('')
    try {
      const fresh = (await actions.refreshProjection(conversationId)) ?? projection
      if (!fresh) throw new Error('无法读取当前会话，请刷新后重试。')
      const body = {
        expectedConversationRevision: fresh.conversation.revision,
        space: space ? { id: space.id, version: space.version } : null,
      }
      const result = await bindStudioConversationSpace(
        conversationId,
        body,
        bindKeys.keyFor(JSON.stringify([conversationId, body])),
      )
      bindKeys.reset()
      await actions.refreshProjection(conversationId)
      actions.showToast(
        space ? '已绑定协作空间' : '已退出空间绑定',
        space
          ? `${space.name} · 成员 ${result.members.length} 个`
          : '当前会话已恢复原有项目选择',
        'ok',
      )
    } catch (caught) {
      const message = errorText(caught)
      setBindError(message)
      actions.showToast('绑定失败', message, 'error')
      void actions.refreshProjection(conversationId)
    } finally {
      setBindBusy('')
    }
  }

  const renderCreate = () => (
    <form className="studio-spaces studio-edit page-space-form" onSubmit={submitCreate} autoComplete="off">
      <div className="row">
        <button
          type="button"
          className="icon"
          aria-label="返回空间列表"
          title="返回空间列表"
          onClick={() => {
            setView('detail')
            setCreateError('')
          }}
          disabled={createBusy}
        >
          <ArrowLeft size={17} />
        </button>
        <h2>新建协作空间</h2>
      </div>
      <label>
        空间名称
        <input
          value={name}
          onChange={(event) => setName(event.target.value)}
          maxLength={48}
          placeholder="为这个协作空间命名"
          required
          disabled={createBusy}
          autoFocus
        />
      </label>
      <label>
        交换父目录
        <input
          className="mono"
          value={exchangeParentDir}
          onChange={(event) => setExchangeParentDir(event.target.value)}
          placeholder="D:\Matrix\spaces"
          maxLength={400}
          required
          disabled={createBusy}
        />
      </label>
      <div className="studio-derived">
        <FolderOpen size={16} /> <code>{derivedExchange}</code>
      </div>
      <small>
        请输入本机绝对路径。系统会创建 &lt;父目录&gt;/&lt;空间 ID&gt;/exchange 作为交换目录，并拒绝与仓库或工作树重叠的位置。
      </small>

      <div className="between studio-members-title">
        <h3>
          关联项目　<small>{selectedProjectIds.length} / {projects.length}</small>
        </h3>
        <div className="row">
          <button
            type="button"
            onClick={() =>
              setSelectedProjectIds(projects.filter((project) => !selectedProjectIds.includes(project.id)).map((project) => project.id))
            }
            disabled={createBusy || projects.length === 0}
          >
            全选
          </button>
          <button
            type="button"
            onClick={() => setSelectedProjectIds([])}
            disabled={createBusy || selectedProjectIds.length === 0}
          >
            清空
          </button>
        </div>
      </div>

      {projects.length === 0 ? (
        <p className="page-notice page-notice--warn" role="status">
          尚未登记项目，无法创建协作空间。请先在项目列表中添加本机仓库。
        </p>
      ) : null}
      {usableTargets.length === 0 ? (
        <p className="page-notice page-notice--warn" role="status">
          没有可用的 Agent 或引擎目标。请先在设置中配置并启用模型引擎或智能体。
        </p>
      ) : null}

      {projects.length > 0 ? (
        <div className="studio-members">
          {projects.map((project) => {
            const checked = selectedProjectIds.includes(project.id)
            const chosenKey = targetByProject[project.id] ?? defaultTargetKey
            const staleKey = chosenKey && !usableTargets.some((target) => targetKeyOf(target) === chosenKey)
            const treeMode = treeByProject[project.id] ?? 'space'
            return (
              <div className="studio-choice" key={project.id}>
                <label className="studio-check">
                  <input
                    type="checkbox"
                    checked={checked}
                    onChange={(event) => toggleProject(project.id, event.target.checked)}
                    disabled={createBusy}
                  />
                  <FolderGit2 size={16} />
                  <span className="ellipsis">
                    {project.name} · {project.code}
                  </span>
                </label>
                <select
                  aria-label={`${project.code || project.name} 成员目标`}
                  value={chosenKey}
                  disabled={!checked || usableTargets.length === 0 || createBusy}
                  onChange={(event) =>
                    setTargetByProject((current) => ({ ...current, [project.id]: event.target.value }))
                  }
                >
                  {usableTargets.length === 0 ? <option value="">没有可用目标</option> : null}
                  {staleKey ? <option value={chosenKey}>已不可用 · {chosenKey}</option> : null}
                  {usableTargets.map((target) => {
                    const targetKey = targetKeyOf(target)
                    return (
                      <option key={targetKey} value={targetKey}>
                        {target.name} · {target.kind === 'agent' ? 'Agent' : '引擎'}
                      </option>
                    )
                  })}
                </select>
                <select
                  aria-label={`${project.code || project.name} 工作树`}
                  value={treeMode}
                  disabled={!checked || createBusy}
                  onChange={(event) =>
                    setTreeByProject((current) => ({
                      ...current,
                      [project.id]: event.target.value as TreeMode,
                    }))
                  }
                >
                  <option value="base">主工作树 · base</option>
                  <option value="space">空间独立工作树 · space</option>
                </select>
                <small>
                  {checked
                    ? `${treeMode === 'space' ? '为空间创建独立工作树' : '使用项目主工作树'} · 成员目标随空间版本冻结`
                    : '未选择该项目'}
                </small>
              </div>
            )
          })}
        </div>
      ) : null}

      {createError ? (
        <p className="page-notice page-notice--error" role="alert">
          {createError}
        </p>
      ) : null}

      <div className="row studio-edit-actions">
        <button
          type="button"
          className="btn"
          onClick={() => {
            setView('detail')
            setCreateError('')
          }}
          disabled={createBusy}
        >
          取消
        </button>
        <button
          type="submit"
          className="btn primary"
          disabled={createBusy || projects.length === 0 || usableTargets.length === 0}
        >
          {createBusy ? <Loader2 className="page-spin" size={14} /> : <Plus size={14} />}
          {createBusy ? '创建中…' : '创建空间'}
        </button>
      </div>
    </form>
  )

  return (
    <PageDialog className="preferences">
      <div className="modal-body">
        <div className="prefs-shell">
          <nav aria-label="协作空间" className="prefs-nav">
            <div className="between">
              <b>协作空间</b>
            </div>
            <div className="pref-categories">
              <details className="pref-category" open>
                <summary>
                  空间列表
                  <ChevronDown size={12} />
                </summary>
                <button
                  type="button"
                  aria-current={view === 'create' ? 'true' : undefined}
                  onClick={openCreate}
                >
                  <Plus size={17} />
                  <span>新建空间</span>
                </button>
                {spaces.map((space) => (
                  <button
                    type="button"
                    key={space.id}
                    title={space.name}
                    aria-current={view === 'detail' && selected?.id === space.id ? 'true' : undefined}
                    onClick={() => {
                      setSelectedId(space.id)
                      setView('detail')
                      setCreateError('')
                      setBindError('')
                    }}
                  >
                    <Boxes size={17} />
                    <span className="ellipsis">{space.name}</span>
                  </button>
                ))}
                {!loading && spaces.length === 0 ? <p className="page-nav-empty">暂无空间</p> : null}
              </details>
            </div>
            <button
              type="button"
              className="pref-back"
              aria-label="返回工作区"
              title="返回工作区"
              onClick={actions.closePage}
            >
              <ArrowLeft size={16} />
              <span>返回工作区</span>
              <kbd>Esc</kbd>
            </button>
          </nav>

          <div className="prefs-main">
            <header className="between">
              <h2 id="prefTitle">协作空间</h2>
              <button
                type="button"
                className="icon"
                aria-label="关闭协作空间"
                title="关闭协作空间"
                onClick={actions.closePage}
              >
                <X size={18} />
              </button>
            </header>
            <div id="prefContent" data-page="spaces">
              {view === 'create' ? (
                renderCreate()
              ) : (
                <div className="studio-spaces">
                  {loading && spaces.length === 0 ? <LoadingLine label="加载协作空间…" /> : null}
                  {loadError && spaces.length === 0 ? (
                    <div className="page-empty">
                      <Boxes size={26} />
                      <b>无法加载新版协作空间</b>
                      <span>{loadError}</span>
                      <button type="button" className="btn" onClick={() => void loadSpaces()}>
                        <RefreshCw size={14} />
                        重试
                      </button>
                    </div>
                  ) : null}

                  {selected ? (
                    <>
                      <div className="between studio-space-head">
                        <select
                          aria-label="选择协作空间"
                          value={selected.id}
                          onChange={(event) => {
                            setSelectedId(event.target.value)
                            setBindError('')
                          }}
                        >
                          {spaces.map((space) => (
                            <option key={space.id} value={space.id}>
                              {space.name} · {space.id}
                            </option>
                          ))}
                        </select>
                        <div className="row">
                          <button
                            type="button"
                            className="btn"
                            onClick={() => void loadSpaces(true)}
                            disabled={loading}
                          >
                            <RefreshCw size={14} className={loading ? 'page-spin' : undefined} />
                            刷新
                          </button>
                          <button type="button" className="btn" onClick={openCreate}>
                            <Plus size={14} />
                            新建空间
                          </button>
                        </div>
                      </div>

                      {loadError ? (
                        <p className="page-notice page-notice--warn">
                          刷新失败：{loadError}（显示上次结果）
                        </p>
                      ) : null}

                      <div className="between studio-space-toolbar">
                        <div className="studio-dir flex">
                          <div>
                            <FolderOpen size={17} /> <code>{selected.exchangeDir}</code>
                          </div>
                          <small>
                            交换目录
                            {selected.exchangeParentDir
                              ? ` · 父目录 ${selected.exchangeParentDir}`
                              : ''}
                          </small>
                        </div>
                        <div className="row">
                          {boundSpaceId === selected.id ? (
                            <button
                              type="button"
                              className="btn"
                              onClick={() => void bindSpace(null)}
                              disabled={!conversationId || !canBind || !!bindBusy}
                              title={
                                !canBind
                                  ? '当前后端未开启空间绑定能力'
                                  : !conversationId
                                    ? '请先打开或新建一个会话'
                                    : '退出空间绑定'
                              }
                            >
                              {bindBusy === 'unbind' ? (
                                <Loader2 className="page-spin" size={14} />
                              ) : (
                                <Unlink size={14} />
                              )}
                              退出当前空间
                            </button>
                          ) : (
                            <button
                              type="button"
                              className="btn primary"
                              onClick={() => void bindSpace(selected)}
                              disabled={!conversationId || !canBind || !!bindBusy}
                              title={
                                !canBind
                                  ? '当前后端未开启空间绑定能力'
                                  : !conversationId
                                    ? '请先打开或新建一个会话'
                                    : '将当前会话绑定到此空间'
                              }
                            >
                              {bindBusy === selected.id ? (
                                <Loader2 className="page-spin" size={14} />
                              ) : (
                                <Link2 size={14} />
                              )}
                              绑定当前会话
                            </button>
                          )}
                        </div>
                      </div>

                      {!canBind ? (
                        <p className="page-notice page-notice--warn">
                          当前后端未开启空间绑定能力（capabilities.spaceBinding=false）。
                        </p>
                      ) : null}

                      <div className="page-space-binding">
                        <Boxes size={15} />
                        <b>当前会话</b>
                        <span>
                          {conversationId ? (
                            boundSpaceId ? (
                              <>
                                已绑定空间 <b>{boundSpaceName}</b>
                              </>
                            ) : (
                              '未绑定协作空间'
                            )
                          ) : (
                            '没有活动会话（请先打开或新建会话）'
                          )}
                        </span>
                        {projection ? <small>修订 {projection.conversation.revision}</small> : null}
                        <div className="row">
                          {boundSpaceId === selected.id ? (
                            <Pill tone="ok">当前选中空间已绑定</Pill>
                          ) : boundSpaceId ? (
                            <Pill tone="info">已绑定其他空间</Pill>
                          ) : (
                            <Pill tone="muted">未绑定</Pill>
                          )}
                        </div>
                      </div>
                      {bindError ? (
                        <p className="page-notice page-notice--error" role="alert">
                          {bindError}
                        </p>
                      ) : null}
                      {selected.archivedAt ? (
                        <p className="page-notice page-notice--warn">
                          该空间已归档（{selected.archivedAt}）。
                        </p>
                      ) : null}

                      <div className="page-stat-grid">
                        <div className="page-stat">
                          <b>{selected.members.length}</b>
                          <small>成员项目</small>
                        </div>
                        <div className="page-stat">
                          <b>v{selected.version}</b>
                          <small>空间版本</small>
                        </div>
                        <div className="page-stat">
                          <b>{selected.exchangeParentDir || '—'}</b>
                          <small>交换父目录</small>
                        </div>
                      </div>

                      <div className="between studio-members-title">
                        <h3>项目与成员 · {selected.members.length}</h3>
                        <small>成员目标与工作树模式</small>
                      </div>
                      {selected.members.length === 0 ? (
                        <p className="page-muted">该空间没有成员。</p>
                      ) : (
                        <div className="studio-members">
                          {selected.members.map((member) => {
                            const project = projects.find((item) => item.id === member.projectId)
                            const target = targets.find(
                              (item) =>
                                item.kind === member.target.kind &&
                                item.id === member.target.id &&
                                item.version === member.target.version,
                            )
                            return (
                              <div className="studio-member" key={member.projectId}>
                                <div className="row">
                                  <FolderGit2 size={16} />
                                  <b className="ellipsis">{project?.name ?? member.projectId}</b>
                                  <small>{project?.code ?? member.projectId}</small>
                                </div>
                                <div className="row">
                                  <Users size={15} />
                                  <span className="ellipsis">
                                    {target?.name ?? `${member.target.kind}:${member.target.id}`}
                                  </span>
                                  <small>
                                    {member.target.kind}
                                    {target ? '' : ` @v${member.target.version}`}
                                  </small>
                                </div>
                                <div className="stack">
                                  <span>
                                    <GitBranch size={14} />{' '}
                                    {member.treeMode === 'space'
                                      ? '空间独立工作树 · space'
                                      : '主工作树 · base'}
                                  </span>
                                  <small className="mono">
                                    target {member.target.kind}:{member.target.id}@v
                                    {member.target.version}
                                  </small>
                                </div>
                              </div>
                            )
                          })}
                        </div>
                      )}
                    </>
                  ) : null}

                  {!loading && !loadError && !selected ? (
                    <div className="studio-none">
                      <Boxes size={44} />
                      <h3>创建协作空间</h3>
                      <p>选择交换目录，为多个项目指定成员目标和工作树模式。</p>
                      <button type="button" className="btn primary" onClick={openCreate}>
                        <Plus size={15} />
                        新建空间
                      </button>
                    </div>
                  ) : null}

                  {legacyList.length > 0 ? (
                    <section className="page-legacy">
                      <h3>旧版空间（只读）</h3>
                      {loadError ? (
                        <p className="page-notice page-notice--warn">
                          新版空间接口不可用，以下为旧版 /spaces 数据，仅作只读参考。
                        </p>
                      ) : (
                        <p className="page-muted">
                          来自旧版 /spaces 的空间记录；新版会话绑定请使用上方协作空间。
                        </p>
                      )}
                      <div className="pref-group" style={{ marginTop: 10 }}>
                        {legacyList.map((space) => (
                          <div className="cat-row" key={`legacy-${space.id}`}>
                            <span className="avatar page-avatar-blue">
                              <Boxes size={15} />
                            </span>
                            <div className="flex stack page-row-main">
                              <div className="row page-row-title">
                                <b>{space.name || space.id}</b>
                                <Pill tone="muted">旧版</Pill>
                              </div>
                              <small>
                                <code>{space.id}</code> ·{' '}
                                {(space.projectIds ?? []).length > 0
                                  ? (space.projectIds ?? [])
                                      .map(
                                        (projectId) =>
                                          projects.find((project) => project.id === projectId)?.name ??
                                          projectId,
                                      )
                                      .join('、')
                                  : '无关联项目'}
                              </small>
                            </div>
                          </div>
                        ))}
                      </div>
                    </section>
                  ) : null}
                </div>
              )}
            </div>
          </div>
        </div>
      </div>
    </PageDialog>
  )
}
