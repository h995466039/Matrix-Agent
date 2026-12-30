import { useCallback, useEffect, useMemo, useRef, useState, type CSSProperties, type FormEvent } from 'react'
import {
  ArrowLeft,
  Boxes,
  ChevronRight,
  CircleAlert,
  FolderGit2,
  FolderOpen,
  GitBranch,
  Link2,
  Loader2,
  Pencil,
  Plus,
  RefreshCw,
  Trash2,
  Unlink,
  Users,
  Workflow,
} from 'lucide-react'
import {
  bindStudioConversationSpace,
  createStudioSpaceP1,
  forkStudioConversation,
  listLegacySpaces,
  listStudioSpacesP1,
  type P1CreateSpaceBody,
  type P1ForkResult,
  type P1LegacySpace,
  type P1SpaceMember,
  type P1StudioSpace,
  type P1TargetKey,
} from '../../features/studio/p1/p1Api'
import { useActiveProjection, useStudio, useStudioActions, useStudioStore } from '../store'
import { studioPlanSpace } from './workflowSpaces'
import { errorText, isDraftKey, targetKeyOf } from '../types'
import { LoadingLine, PageDialog, Pill, formatDateTime, pageWrite, useIdempotencyKey } from './ui'
import { SettingsNav, useCompactSettingsNav } from './settings/SettingsNav'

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

const FORKABLE_KINDS = new Set([
  'message',
  'activity',
  'plan',
  'change',
  'test',
  'collaboration',
  'decision',
  'delivery',
])
const FORKABLE_DONE_STATES = new Set([
  'completed',
  'complete',
  'final',
  'done',
  'passed',
  'accepted',
  'resolved',
  'succeeded',
  'success',
])

function latestForkableSeq(
  items: Array<{ seq: number; kind: string; payload?: Record<string, unknown> | null }> | undefined,
): number | null {
  if (!items?.length) return null
  for (let index = items.length - 1; index >= 0; index -= 1) {
    const item = items[index]!
    if (!FORKABLE_KINDS.has(item.kind)) continue
    const payload = item.payload ?? {}
    if (payload.private === true || payload.hidden === true || payload.visibility === 'private') {
      continue
    }
    const state = payload.state
    if (state !== undefined && state !== null) {
      if (typeof state !== 'string') continue
      if (!FORKABLE_DONE_STATES.has(state.toLowerCase())) continue
    }
    return item.seq
  }
  return null
}

function errorConversationIds(error: unknown): string[] {
  if (!error || typeof error !== 'object') return []
  const candidate = error as {
    details?: { conversationIds?: unknown }
    data?: { details?: { conversationIds?: unknown } }
  }
  const ids = candidate.details?.conversationIds ?? candidate.data?.details?.conversationIds
  return Array.isArray(ids) ? ids.filter((id): id is string => typeof id === 'string') : []
}

export default function SpacesPage() {
  const actions = useStudioActions()
  const store = useStudioStore()
  const workflow = store.workflowDraft
  const projects = useStudio((s) => s.projects)
  const targets = useStudio((s) => s.targets)
  const legacyFromStore = useStudio((s) => s.spaces)
  const conversations = useStudio((s) => s.conversations)
  const capabilities = useStudio((s) => s.capabilities)
  const activeTab = useStudio((s) => s.activeTab)
  const projection = useActiveProjection()
  const conversationId = activeTab && !isDraftKey(activeTab) ? activeTab : null
  const boundSpaceId = projection?.conversation.spaceId ?? null
  const boundVersion = projection?.studio?.boundSpaceVersion
  const fixedCheckout = projection?.studio?.checkouts?.some((checkout) => checkout.rootKind === 'linked')
  const canBind = capabilities?.features?.spaceBinding !== false
  const forkEnabled = capabilities?.features?.fork === true
  const defaultTreeMode: TreeMode = forkEnabled ? 'space' : 'base'
  const forkSeq = useMemo(() => latestForkableSeq(projection?.items), [projection])
  const treeModeLabel = useCallback(
    (mode: TreeMode) =>
      mode === 'space'
        ? forkEnabled
          ? '空间独立工作树'
          : '空间独立工作树（当前版本未开放）'
        : '主工作树',
    [forkEnabled],
  )

  const [spaces, setSpaces] = useState<P1StudioSpace[]>([])
  const [loading, setLoading] = useState(true)
  const [loadError, setLoadError] = useState('')
  const [selectedId, setSelectedId] = useState<string | null>(workflow?.space?.id ?? null)
  const [view, setView] = useState<'detail' | 'create' | 'edit'>('detail')
  const [editIntent, setEditIntent] = useState<'edit' | 'members'>('edit')
  const [legacySpaces, setLegacySpaces] = useState<P1LegacySpace[]>([])
  const [focusProjectId, setFocusProjectId] = useState<string | null>(null)
  const { compact, collapsed, setCollapsed } = useCompactSettingsNav()
  const mainRef = useRef<HTMLDivElement>(null)
  const nameInputRef = useRef<HTMLInputElement>(null)
  const dirInputRef = useRef<HTMLInputElement>(null)
  const memberPickerRef = useRef<HTMLDivElement>(null)
  const returnFocusKeyRef = useRef<string | null>(null)

  const [name, setName] = useState('')
  const [exchangeParentDir, setExchangeParentDir] = useState(readStoredDir)
  const [selectedProjectIds, setSelectedProjectIds] = useState<string[]>([])
  const [targetByProject, setTargetByProject] = useState<Record<string, string>>({})
  const [treeByProject, setTreeByProject] = useState<Record<string, TreeMode>>({})
  const [coordinatorKey, setCoordinatorKey] = useState('')
  const [createBusy, setCreateBusy] = useState(false)
  const [createError, setCreateError] = useState('')
  const [createFailed, setCreateFailed] = useState(false)
  const keys = useIdempotencyKey('p1-space')

  const [bindBusy, setBindBusy] = useState('')
  const [bindError, setBindError] = useState<{ message: string; unbind: boolean } | null>(null)
  const bindKeys = useIdempotencyKey('space-bind')
  const [forkBusy, setForkBusy] = useState(false)
  const [forkError, setForkError] = useState('')
  const [lastFork, setLastFork] = useState<P1ForkResult | null>(null)
  const forkKeys = useIdempotencyKey('space-fork')

  const [removeConfirm, setRemoveConfirm] = useState(false)
  const [removeBusy, setRemoveBusy] = useState(false)
  const [removeError, setRemoveError] = useState('')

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
    void actions.refreshConversations()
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
    const bases = targets.filter(
      (target) => target.kind === 'bot' || target.kind === 'agent' || target.kind === 'engine',
    )
    const free = bases.filter((target) => !target.reason)
    const list = free.length > 0 ? free : bases
    const rank = (kind: string) => (kind === 'agent' ? 0 : kind === 'bot' ? 1 : 2)
    return list.toSorted((a, b) => {
      if (a.kind === b.kind) return a.name.localeCompare(b.name)
      return rank(a.kind) - rank(b.kind)
    })
  }, [targets])

  const coordinatorTargets = useMemo(() => {
    const list = targets.filter(
      (target) =>
        (target.kind === 'bot' || target.kind === 'agent') &&
        !target.reason &&
        (target.routes.includes('reply') || target.routes.length === 0),
    )
    return list.toSorted((a, b) => {
      if (a.kind === b.kind) return a.name.localeCompare(b.name)
      return a.kind === 'agent' ? -1 : 1
    })
  }, [targets])

  const defaultTargetKey = usableTargets.length > 0 ? targetKeyOf(usableTargets[0]) : ''
  const selectedCoordinatorTarget = coordinatorTargets.find(
    (target) => targetKeyOf(target) === coordinatorKey,
  )
  const staleCoordinatorKey =
    coordinatorKey && !selectedCoordinatorTarget ? coordinatorKey : ''
  const coordinatorKeyLabel = (key: string): string => {
    const live = targets.find((target) => targetKeyOf(target) === key)
    if (!live) return key
    return `${live.name} · ${live.kind === 'bot' ? 'Bot' : 'Agent'}`
  }

  const selected = useMemo(
    () => spaces.find((space) => space.id === selectedId) ?? spaces[0] ?? null,
    [spaces, selectedId],
  )

  const selectedBound = Boolean(selected && boundSpaceId === selected.id)
  const outdatedBinding = selectedBound && boundVersion != null && boundVersion !== selected?.version
  const bindBlocked = !canBind || !conversationId || !!fixedCheckout || !!bindBusy
  const boundSpaceName = boundSpaceId
    ? spaces.find((space) => space.id === boundSpaceId)?.name ??
      legacyList.find((space) => space.id === boundSpaceId)?.name ??
      boundSpaceId
    : null
  const conversationTitle =
    projection?.conversation.title ||
    projection?.conversation.titleEn ||
    conversationId ||
    '当前会话'
  const conversationCode = projection?.conversation.code ?? ''
  const boundConversations = useMemo(
    () =>
      selected
        ? conversations.filter((item) => item.conversation.spaceId === selected.id)
        : [],
    [conversations, selected],
  )

  const derivedExchange = useMemo(() => {
    if (view === 'edit' && selected) return selected.exchangeDir
    const parent = exchangeParentDir.trim().replace(/[\\/]+$/, '')
    if (!parent) return '父目录 / <空间 ID> / exchange'
    const separator = parent.includes('\\') ? '\\' : '/'
    return `${parent}${separator}<空间 ID>${separator}exchange`
  }, [exchangeParentDir, selected, view])

  const focusMember =
    selected?.members.find((member) => member.projectId === focusProjectId) ??
    selected?.members[0] ??
    null
  const focusProject = focusMember
    ? projects.find((project) => project.id === focusMember.projectId)
    : null
  const diagramMembers = selected?.members ?? []
  const diagramStep = 52
  const diagramCenter = Math.max(1, diagramMembers.length) * (diagramStep / 2)
  const forkBlockedReason = !forkEnabled
    ? '当前版本未开放派生会话。'
    : !conversationId
      ? '请先打开一个会话。'
      : !selectedBound || outdatedBinding
        ? '先将当前会话绑定到所选空间的最新版本。'
        : !forkSeq
          ? '当前会话没有可派生的已完成公开记录。'
          : ''

  const targetLabelOf = (target: P1SpaceMember['target']): string => {
    const live = targets.find(
      (item) =>
        item.kind === target.kind && item.id === target.id && item.version === target.version,
    )
    return live?.name ?? `${target.kind}:${target.id}@v${target.version}`
  }

  const coordinatorLabelOf = (target: P1TargetKey | null | undefined): string => {
    if (!target || target.kind === 'team') return 'Matrix · 内置协调员'
    const live = targets.find(
      (item) =>
        item.kind === target.kind && item.id === target.id && item.version === target.version,
    )
    return `${live?.name ?? `${target.kind}:${target.id}@v${target.version}`} · ${
      target.kind === 'bot' ? 'Bot' : target.kind === 'agent' ? 'Agent' : target.kind
    }`
  }

  const returnToPlan = (space?: P1StudioSpace) => {
    if (!workflow || store.workflowDraft !== workflow || store.getState().page !== 'spaces') return
    if (space) {
      store.workflowDraft = { ...workflow, space: studioPlanSpace(space) }
    }
    actions.openPage('orchestration')
  }

  const close = () => {
    if (createBusy) return
    if (workflow) returnToPlan()
    else actions.closePage()
  }

  const openCreate = () => {
    returnFocusKeyRef.current = 'create'
    const requested = workflow?.scopeMode === 'selected' ? workflow.selectedProjectIds : workflow?.space?.projectIds
    setSelectedProjectIds(projects.filter((p) => requested?.includes(p.id)).map((p) => p.id))
    setTargetByProject({})
    setTreeByProject({})
    setCoordinatorKey('')
    setName('')
    setCreateError('')
    setCreateFailed(false)
    setBindError(null)
    setForkError('')
    setRemoveConfirm(false)
    setRemoveError('')
    setExchangeParentDir((current) => current.trim() || spaces[0]?.exchangeParentDir || '')
    setEditIntent('edit')
    setView('create')
  }

  const openEdit = (
    intent: 'edit' | 'members' = 'edit',
    focusKey: 'edit' | 'manage' = intent === 'members' ? 'manage' : 'edit',
  ) => {
    if (!selected) return
    returnFocusKeyRef.current = focusKey
    setName(selected.name)
    setExchangeParentDir(selected.exchangeParentDir)
    setSelectedProjectIds(selected.members.map((member) => member.projectId))
    const nextTargets: Record<string, string> = {}
    const nextTrees: Record<string, TreeMode> = {}
    for (const member of selected.members) {
      nextTargets[member.projectId] = targetKeyOf(member.target)
      nextTrees[member.projectId] = member.treeMode === 'base' ? 'base' : 'space'
    }
    setTargetByProject(nextTargets)
    setTreeByProject(nextTrees)
    setCoordinatorKey(selected.coordinator ? targetKeyOf(selected.coordinator) : '')
    setCreateError('')
    setCreateFailed(false)
    setBindError(null)
    setForkError('')
    setRemoveConfirm(false)
    setRemoveError('')
    setEditIntent(intent)
    setView('edit')
  }

  const toggleProject = (projectId: string, checked: boolean) => {
    setCreateError('')
    setCreateFailed(false)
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
        current[projectId] ? current : { ...current, [projectId]: defaultTreeMode },
      )
    }
  }

  async function submitCreate(event: FormEvent<HTMLFormElement>) {
    event.preventDefault()
    if (createBusy) return
    const editing = view === 'edit' && selected
    const nameValue = name.trim()
    const dirValue = exchangeParentDir.trim()
    if (!nameValue) {
      setCreateError('请填写空间名称。')
      setCreateFailed(false)
      nameInputRef.current?.focus()
      return
    }
    if (!editing && !dirValue) {
      setCreateError('请填写交换父目录（本机绝对路径）。')
      setCreateFailed(false)
      dirInputRef.current?.focus()
      return
    }
    const chosen = projects.filter((project) => selectedProjectIds.includes(project.id))
    if (chosen.length === 0) {
      setCreateError('至少选择一个项目作为空间成员。')
      setCreateFailed(false)
      memberPickerRef.current
        ?.querySelector<HTMLInputElement>('input[type="checkbox"]')
        ?.focus()
      return
    }
    const members: P1SpaceMember[] = []
    for (const project of chosen) {
      const key = targetByProject[project.id] ?? defaultTargetKey
      const target = usableTargets.find((item) => targetKeyOf(item) === key)
      const previous = editing ? editing.members.find((m) => m.projectId === project.id) : null
      if (!target && !previous) {
        setCreateError(`项目 ${project.code || project.name} 没有可用的启用目标。`)
        setCreateFailed(false)
        return
      }
      const frozen = target
        ? { kind: target.kind, id: target.id, version: target.version }
        : previous!.target
      members.push({
        projectId: project.id,
        target: frozen,
        treeMode: (treeByProject[project.id] ?? defaultTreeMode) === 'base' ? 'base' : 'space',
      })
    }
    let coordinator: P1TargetKey | null = null
    if (coordinatorKey) {
      const found = coordinatorTargets.find((target) => targetKeyOf(target) === coordinatorKey)
      if (found) {
        coordinator = { kind: found.kind, id: found.id, version: found.version }
      } else if (
        editing &&
        editing.coordinator &&
        targetKeyOf(editing.coordinator) === coordinatorKey
      ) {
        coordinator = editing.coordinator
      } else {
        setCreateError('所选协调员已不可用，请重新选择 Matrix、Bot 或 Agent 协调员。')
        setCreateFailed(false)
        return
      }
    }
    setCreateBusy(true)
    setCreateError('')
    setCreateFailed(false)
    try {
      if (editing) {
        const body = {
          expectedVersion: editing.version,
          name: nameValue,
          members,
          coordinator,
        }
        const result = await pageWrite<{ item: P1StudioSpace }>(
          'PATCH',
          `/studio/spaces/${encodeURIComponent(editing.id)}`,
          body,
        )
        const item = result.item
        setSpaces((current) => current.map((space) => (space.id === item.id ? item : space)))
        setSelectedId(item.id)
        returnFocusKeyRef.current = editIntent === 'members' ? 'manage' : 'edit'
        setView('detail')
        actions.showToast('协作空间已更新', `${item.name} · v${item.version}`, 'ok')
        if (workflow) returnToPlan(item)
        return
      }
      const body: P1CreateSpaceBody = {
        name: nameValue,
        exchangeParentDir: dirValue,
        members,
        coordinator,
      }
      const result = await createStudioSpaceP1(body, keys.keyFor(JSON.stringify(body)))
      keys.reset()
      const item = result.item
      setSpaces((current) => [item, ...current.filter((space) => space.id !== item.id)])
      storeDir(dirValue)
      if (workflow) {
        actions.showToast('协作空间已创建', item.name + ' · 请核对预演范围', 'ok')
        returnToPlan(item)
        return
      }
      await actions.refreshProjects()
      setSelectedId(item.id)
      returnFocusKeyRef.current = 'edit'
      setView('detail')
      actions.showToast('协作空间已创建', `${item.name} · ${item.exchangeDir}`, 'ok')
    } catch (caught) {
      const message = errorText(caught)
      setCreateError(message)
      setCreateFailed(true)
      actions.showToast(editing ? '更新空间失败' : '创建空间失败', message, 'error')
    } finally {
      setCreateBusy(false)
    }
  }

  async function removeSelectedSpace() {
    if (!selected || removeBusy) return
    setRemoveBusy(true)
    setRemoveError('')
    try {
      const body = { expectedVersion: selected.version }
      await pageWrite<{ removed: boolean; item: P1StudioSpace }>(
        'DELETE',
        `/studio/spaces/${encodeURIComponent(selected.id)}`,
        body,
      )
      const removedId = selected.id
      const remaining = spaces.filter((space) => space.id !== removedId)
      setSpaces(remaining)
      setSelectedId(remaining[0]?.id ?? null)
      setRemoveConfirm(false)
      returnFocusKeyRef.current = 'space-select'
      actions.showToast('协作空间已移除并归档', selected.name, 'ok')
      if (conversationId) void actions.refreshProjection(conversationId)
      void actions.refreshProjects()
    } catch (caught) {
      const boundIds = errorConversationIds(caught)
      const message = boundIds.length
        ? `仍有 ${boundIds.length} 个会话绑定此空间（${boundIds.join('、')}），请先退出绑定再移除。`
        : errorText(caught)
      setRemoveError(message)
      void actions.refreshConversations()
      actions.showToast('移除空间失败', message, 'error')
    } finally {
      setRemoveBusy(false)
    }
  }

  async function bindSpace(space: P1StudioSpace | null) {
    if (bindBusy) return
    if (!conversationId) return
    setBindBusy(space ? space.id : 'unbind')
    setBindError(null)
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
      if (space && workflow) returnToPlan(space)
    } catch (caught) {
      const message = errorText(caught)
      setBindError({ message, unbind: !space })
      if ((caught as { status?: number }).status === 409) void loadSpaces(true)
      actions.showToast('绑定失败', message, 'error')
      void actions.refreshProjection(conversationId)
    } finally {
      setBindBusy('')
    }
  }

  async function forkCurrentConversation() {
    if (!forkEnabled || !conversationId || forkBusy) return
    if (boundSpaceId !== selected?.id) {
      setForkError('先将当前会话绑定到所选空间，再派生新的工作树。')
      return
    }
    if (!forkSeq) {
      setForkError('当前会话没有可派生的已完成公开记录。')
      return
    }
    const fresh = (await actions.refreshProjection(conversationId).catch(() => null)) ?? projection
    if (!fresh) {
      setForkError('无法读取当前会话，请刷新后重试。')
      return
    }
    const body = {
      expectedConversationRevision: fresh.conversation.revision,
      throughSeq: forkSeq,
    }
    setForkBusy(true)
    setForkError('')
    try {
      const result = await forkStudioConversation(
        conversationId,
        body,
        forkKeys.keyFor(JSON.stringify([conversationId, body])),
      )
      forkKeys.reset()
      setLastFork(result)
      actions.showToast(
        '已派生会话',
        `${result.conversation.id} · ${result.worktrees.length} 个独立工作树`,
        'ok',
      )
      await actions.refreshConversations()
      await actions.openConversation(result.conversation.id)
    } catch (caught) {
      const message = errorText(caught)
      setForkError(message)
      actions.showToast('派生失败', message, 'error')
    } finally {
      setForkBusy(false)
    }
  }

  const returnToDetail = () => {
    setView('detail')
    setCreateError('')
    setCreateFailed(false)
  }

  const renderForm = () => {
    const editing = view === 'edit' && !!selected
    const managingMembers = editing && editIntent === 'members'
    const missingMembers = projects.length > 0 && selectedProjectIds.length === 0
    return (
    <form
      className="studio-spaces studio-edit page-space-form page-reveal"
      onSubmit={submitCreate}
      autoComplete="off"
    >
      <div className="row">
        <button
          type="button"
          className="icon"
          aria-label="返回空间列表"
          title="返回空间列表"
          onClick={returnToDetail}
          disabled={createBusy}
        >
          <ArrowLeft size={17} />
        </button>
        <h2>{managingMembers ? '管理空间成员' : editing ? '编辑协作空间' : '新建协作空间'}</h2>
      </div>
      <label>
        空间名称
        <input
          ref={nameInputRef}
          value={name}
          onChange={(event) => {
            setName(event.target.value)
            setCreateError('')
            setCreateFailed(false)
          }}
          maxLength={48}
          placeholder="为这个协作空间命名"
          required
          disabled={createBusy}
        />
      </label>
      <label>
        交换父目录
        <input
          ref={dirInputRef}
          className="mono"
          value={exchangeParentDir}
          onChange={(event) => {
            setExchangeParentDir(event.target.value)
            setCreateError('')
            setCreateFailed(false)
          }}
          placeholder="D:\Matrix\spaces"
          maxLength={400}
          required={!editing}
          readOnly={editing}
          disabled={createBusy}
        />
      </label>
      <div className="studio-derived">
        <FolderOpen size={16} /> <code>{derivedExchange}</code>
      </div>
      <small>
        {editing
          ? '交换父目录创建后不可修改；可调整空间名称、协调员、成员目标（Bot / Agent / 引擎）和各项目的工作树模式。'
          : '请输入本机绝对路径。系统会创建 <父目录>/<空间 ID>/exchange 作为交换目录，并拒绝与仓库或工作树重叠的位置。'}
      </small>

      <label className="studio-coordinator-field">
        协调员
        <select
          aria-label="协作空间协调员"
          value={coordinatorKey}
          disabled={createBusy}
          onChange={(event) => {
            setCoordinatorKey(event.target.value)
            setCreateError('')
            setCreateFailed(false)
          }}
        >
          <option value="">Matrix · 内置协调员（默认）</option>
          {staleCoordinatorKey ? (
            <option value={staleCoordinatorKey}>
              已不可用 · {coordinatorKeyLabel(staleCoordinatorKey)}
            </option>
          ) : null}
          {coordinatorTargets.map((target) => (
            <option key={targetKeyOf(target)} value={targetKeyOf(target)}>
              {target.name} · {target.kind === 'bot' ? 'Bot' : 'Agent'}
            </option>
          ))}
        </select>
        <small>
          {coordinatorTargets.length === 0
            ? '当前没有可用的 Bot 或 Agent 协调员，仅可使用内置 Matrix。'
            : '默认由内置 Matrix 协调；也可以手动指定一个 Bot 或 Agent 作为本空间的协调员，绑定会话后由它负责选仓、协调和方案汇总。'}
        </small>
      </label>

      <div className="between studio-members-title">
        <h3>
          关联项目　<small>{selectedProjectIds.length} / {projects.length}</small>
        </h3>
        <div className="row">
          <button
            type="button"
            onClick={() => {
              setSelectedProjectIds(
                projects
                  .filter((project) => !selectedProjectIds.includes(project.id))
                  .map((project) => project.id),
              )
              setCreateError('')
              setCreateFailed(false)
            }}
            disabled={createBusy || projects.length === 0}
          >
            全选
          </button>
          <button
            type="button"
            onClick={() => {
              setSelectedProjectIds([])
              setCreateError('')
              setCreateFailed(false)
            }}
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
          没有可用的 Bot、Agent 或引擎目标。请先在设置中配置并启用模型、Bot、智能体或引擎。
        </p>
      ) : null}

      {projects.length > 0 ? (
        <div className="studio-member-picker" ref={memberPickerRef}>
          <p className="studio-choice-note">
            目标版本随空间冻结；Bot / Agent 以角色指令协作，工程由受管引擎执行。
          </p>
          <div className="studio-choice-head" aria-hidden="true">
            <span>项目</span>
            <span>执行者</span>
            <span>工作树</span>
          </div>
          <div className="studio-members">
            {projects.map((project) => {
              const checked = selectedProjectIds.includes(project.id)
              const chosenKey = targetByProject[project.id] ?? defaultTargetKey
              const staleKey =
                chosenKey && !usableTargets.some((target) => targetKeyOf(target) === chosenKey)
              const treeMode = treeByProject[project.id] ?? defaultTreeMode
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
                    <span className="studio-choice-name" title={`${project.name} · ${project.code}`}>
                      <b>{project.name}</b>
                      <small>{project.code}</small>
                    </span>
                  </label>
                  <select
                    aria-label={`${project.code || project.name} 成员目标`}
                    value={chosenKey}
                    disabled={!checked || usableTargets.length === 0 || createBusy}
                    onChange={(event) => {
                      setTargetByProject((current) => ({
                        ...current,
                        [project.id]: event.target.value,
                      }))
                      setCreateError('')
                      setCreateFailed(false)
                    }}
                  >
                    {usableTargets.length === 0 ? <option value="">没有可用目标</option> : null}
                    {staleKey ? <option value={chosenKey}>已不可用 · {chosenKey}</option> : null}
                    {usableTargets.map((target) => {
                      const targetKey = targetKeyOf(target)
                      return (
                        <option key={targetKey} value={targetKey}>
                          {target.name} ·{' '}
                          {target.kind === 'bot'
                            ? 'Bot'
                            : target.kind === 'agent'
                              ? 'Agent'
                              : '引擎'}
                        </option>
                      )
                    })}
                  </select>
                  <select
                    aria-label={`${project.code || project.name} 工作树`}
                    value={treeMode}
                    disabled={!checked || createBusy}
                    onChange={(event) => {
                      setTreeByProject((current) => ({
                        ...current,
                        [project.id]: event.target.value as TreeMode,
                      }))
                      setCreateError('')
                      setCreateFailed(false)
                    }}
                  >
                    <option value="base">主工作树</option>
                    <option value="space" disabled={!forkEnabled}>
                      {forkEnabled ? '空间独立工作树' : '空间独立工作树（当前版本未开放）'}
                    </option>
                  </select>
                </div>
              )
            })}
          </div>
        </div>
      ) : null}

      <div
        className={`studio-action-feedback${createError ? ' is-error' : ''}`}
        role={createError ? 'alert' : undefined}
        aria-live="polite"
      >
        {createError ? (
          <>
            <CircleAlert size={14} aria-hidden="true" />
            <span>{createError}</span>
          </>
        ) : (
          <span>
            {missingMembers
              ? '至少选择一个项目后即可创建或保存。'
              : `已选择 ${selectedProjectIds.length} 个项目；成员目标将随空间版本冻结。`}
          </span>
        )}
      </div>

      <div className="row studio-edit-actions">
        <button
          type="button"
          className="btn"
          onClick={returnToDetail}
          disabled={createBusy}
        >
          取消
        </button>
        <button
          type="submit"
          className="btn primary"
          disabled={
            createBusy ||
            projects.length === 0 ||
            selectedProjectIds.length === 0 ||
            (!editing && usableTargets.length === 0)
          }
        >
          {createBusy ? (
            <Loader2 className="page-spin" size={14} />
          ) : editing ? (
            <Pencil size={14} />
          ) : (
            <Plus size={14} />
          )}
          {createBusy
            ? editing
              ? '保存中…'
              : '创建中…'
            : createFailed
              ? editing
                ? '重试保存'
                : '重试创建'
              : editing
                ? '保存更改'
                : workflow ? '创建空间并返回编排' : '创建空间'}
        </button>
      </div>
    </form>
  )
  }

  useEffect(() => {
    if (view === 'create' || view === 'edit') {
      const frame = requestAnimationFrame(() => {
        if (view === 'edit' && editIntent === 'members') {
          const picker = memberPickerRef.current
          picker?.scrollIntoView({ block: 'center' })
          picker?.querySelector<HTMLInputElement>('input[type="checkbox"]')?.focus()
          return
        }
        nameInputRef.current?.focus()
      })
      return () => cancelAnimationFrame(frame)
    }
    const focusKey = returnFocusKeyRef.current
    if (!focusKey) return
    returnFocusKeyRef.current = null
    const frame = requestAnimationFrame(() => {
      const target =
        mainRef.current?.querySelector<HTMLElement>(`[data-space-focus="${focusKey}"]`) ??
        mainRef.current?.querySelector<HTMLElement>('[data-space-focus="space-select"]') ??
        mainRef.current?.querySelector<HTMLElement>('[data-space-focus="create"]')
      target?.focus()
    })
    return () => cancelAnimationFrame(frame)
  }, [view, editIntent])

  useEffect(() => {
    const main = mainRef.current
    if (!main) return
    if (compact && !collapsed) {
      main.setAttribute('inert', '')
      main.setAttribute('aria-hidden', 'true')
    } else {
      main.removeAttribute('inert')
      main.removeAttribute('aria-hidden')
    }
  }, [compact, collapsed, view])

  return (
    <PageDialog className="preferences" title="协作空间" onRequestClose={close}>
      <div className="modal-body">
        <div className={`prefs-shell ${collapsed ? 'short-nav' : ''}`}>
          <SettingsNav
            activeKey="spaces"
            ariaLabel="设置分类"
            collapsed={collapsed}
            onCollapsedChange={setCollapsed}
            onBack={close}
            onSelect={(item) => {
              if (item.key === 'spaces') {
                setView('detail')
                if (compact) setCollapsed(true)
                return
              }
              if (item.external) actions.openPage(item.external)
              else actions.openSettings(item.key)
            }}
          />

          <div className="prefs-main" ref={mainRef}>
            <div id="prefContent" data-page="spaces">
              {workflow ? (
                <div className="row studio-plan-return">
                  <button type="button" className="btn" disabled={createBusy} onClick={close}>
                    <ArrowLeft size={15} /> 返回编排
                  </button>
                  <span className="flex ellipsis" title={workflow.goal}>{workflow.goal || '编排草稿'}</span>
                  {view === 'detail' && selected ? (
                    <button type="button" className="btn primary" onClick={() => returnToPlan(selected)}>
                      用此空间预演
                    </button>
                  ) : null}
                </div>
              ) : null}
              {view === 'create' || view === 'edit' ? (
                renderForm()
              ) : (
                <div className="studio-spaces page-reveal" key={selected?.id ?? 'empty'}>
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
                          data-space-focus="space-select"
                          aria-label="选择协作空间"
                          value={selected.id}
                          onChange={(event) => {
                            setSelectedId(event.target.value)
                            setFocusProjectId(null)
                            setBindError(null)
                            setForkError('')
                            setLastFork(null)
                            setRemoveConfirm(false)
                            setRemoveError('')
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
                          <button
                            type="button"
                            className="btn"
                            onClick={openCreate}
                            data-space-focus="create"
                          >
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

                      <div
                        className="page-space-binding studio-space-coordinator-info"
                        data-space-coordinator={selected.coordinator ? targetKeyOf(selected.coordinator) : 'matrix'}
                      >
                        <Workflow size={15} />
                        <b>协调员</b>
                        <span>{coordinatorLabelOf(selected.coordinator)}</span>
                        <small>
                          {selected.coordinator && selected.coordinator.kind !== 'team'
                            ? '绑定会话后由所选协调员负责选仓与方案协调'
                            : '默认由内置 Matrix 协调多个仓库'}
                        </small>
                      </div>

                      <div className="between studio-space-toolbar">
                        <div className="studio-dir flex">
                          <div>
                            <FolderOpen size={17} /> <code>{selected.exchangeDir}</code>
                          </div>
                          <small>
                            交换目录
                            {selected.exchangeParentDir
                              ? ` · 位于 ${selected.exchangeParentDir}`
                              : ''}
                          </small>
                        </div>
                        <div className="row">
                          <button
                            type="button"
                            className="btn"
                            onClick={() => openEdit('edit', 'edit')}
                            disabled={!!selected.archivedAt || removeBusy}
                            data-space-focus="edit"
                            title={selected.archivedAt ? '已归档的空间不可编辑' : '编辑空间名称、成员目标与工作树'}
                          >
                            <Pencil size={14} />
                            编辑空间
                          </button>
                        </div>
                      </div>

                      {!canBind || fixedCheckout ? (
                        <p className="page-notice page-notice--warn">
                          {fixedCheckout ? '当前会话已固定到本地工作树。请选择其他会话绑定空间。' : '当前版本未开放空间绑定。'}
                        </p>
                      ) : null}

                      <div className="page-space-binding">
                        <Boxes size={15} />
                        <b>当前会话</b>
                        <span className="studio-space-binding-copy">
                          {conversationId ? (
                            <>
                              <b>{conversationTitle}</b>
                              {conversationCode ? <small> · {conversationCode}</small> : null}
                              <small className="studio-space-binding-meta">
                                {boundSpaceId
                                  ? `已绑定「${boundSpaceName ?? boundSpaceId}」${boundVersion ? ` v${boundVersion}` : ''}`
                                  : '未绑定协作空间'}
                                {projection ? ` · 修订 ${projection.conversation.revision}` : ''}
                                {` · 所选空间「${selected.name}」v${selected.version}`}
                              </small>
                            </>
                          ) : (
                            '没有活动会话（请先打开或新建会话）'
                          )}
                        </span>
                        <div className="row studio-space-binding-actions">
                          {selectedBound ? (
                            <>
                              <Pill tone={outdatedBinding ? 'info' : 'ok'}>
                                {outdatedBinding ? '空间已更新' : '当前已绑定'}
                              </Pill>
                              <button
                                type="button"
                                className="btn"
                                onClick={() => void bindSpace(null)}
                                disabled={bindBlocked}
                              >
                                {bindBusy === 'unbind' ? <Loader2 className="page-spin" size={14} /> : <Unlink size={14} />}
                                退出绑定
                              </button>
                            </>
                          ) : (
                            <Pill tone={boundSpaceId ? 'info' : 'muted'}>{boundSpaceId ? '已绑定其他空间' : '未绑定'}</Pill>
                          )}
                          {!selectedBound || outdatedBinding ? (
                            <button
                              type="button"
                              className="btn primary"
                              onClick={() => void bindSpace(selected)}
                              disabled={bindBlocked}
                            >
                              {bindBusy === selected.id ? <Loader2 className="page-spin" size={14} /> : <Link2 size={14} />}
                              {outdatedBinding ? '更新绑定至 v' + selected.version : boundSpaceId ? '改绑到所选空间' : '绑定当前会话'}
                            </button>
                          ) : null}
                        </div>
                      </div>
                      <div
                        className={`studio-inline-feedback${bindError ? ' is-error' : ''}`}
                        role={bindError ? 'alert' : undefined}
                        aria-live="polite"
                      >
                        {bindError ? (
                          <>
                            <CircleAlert size={14} aria-hidden="true" />
                            <span>{bindError.message}</span>
                            {conversationId && canBind ? (
                              <button
                                type="button"
                                className="btn"
                                onClick={() =>
                                  void bindSpace(bindError.unbind ? null : selected)
                                }
                                disabled={!!bindBusy}
                              >
                                重试绑定
                              </button>
                            ) : null}
                          </>
                        ) : (
                          <span>
                            {conversationId
                              ? '绑定会同步当前会话的项目成员、执行者与工作树。'
                              : '打开一个会话后即可绑定或切换空间。'}
                          </span>
                        )}
                      </div>
                      <div className="page-space-binding">
                        <GitBranch size={15} />
                        <b>派生会话</b>
                        <span className="studio-space-binding-copy">
                          {forkBlockedReason ? (
                            forkBlockedReason
                          ) : (
                            <>
                              从「<b>{conversationTitle}</b>」截止到第 {forkSeq} 条已完成公开记录，
                              为所选空间「<b>{selected.name}</b>」的 {selected.members.length}{' '}
                              个成员仓库创建独立工作树与分支。
                            </>
                          )}
                        </span>
                        <div className="row">
                          <button
                            type="button"
                            className="btn"
                            onClick={() => void forkCurrentConversation()}
                            disabled={Boolean(forkBlockedReason) || forkBusy}
                            title={
                              forkBlockedReason ||
                              '为每个成员仓库创建独立工作树后派生'
                            }
                          >
                            {forkBusy ? (
                              <Loader2 className="page-spin" size={14} />
                            ) : (
                              <GitBranch size={14} />
                            )}
                            {forkBusy ? '派生中…' : '派生当前会话'}
                          </button>
                        </div>
                      </div>
                      <div
                        className={`studio-inline-feedback${forkError ? ' is-error' : ''}`}
                        role={forkError ? 'alert' : undefined}
                        aria-live="polite"
                      >
                        {forkError ? (
                          <>
                            <CircleAlert size={14} aria-hidden="true" />
                            <span>{forkError}</span>
                            {!forkBlockedReason ? (
                              <button
                                type="button"
                                className="btn"
                                onClick={() => void forkCurrentConversation()}
                                disabled={forkBusy}
                              >
                                重试派生
                              </button>
                            ) : null}
                          </>
                        ) : (
                          <span>
                            {forkBlockedReason || '派生会创建新会话，不改动当前会话的已有记录。'}
                          </span>
                        )}
                      </div>
                      {lastFork ? (
                        <div className="page-space-binding studio-fork-result">
                          <GitBranch size={15} />
                          <b>最近派生</b>
                          <span>
                            <b>{lastFork.conversation.title || lastFork.conversation.id}</b>
                            {lastFork.conversation.title ? (
                              <small> · {lastFork.conversation.id}</small>
                            ) : null}
                          </span>
                          <div className="stack">
                            {lastFork.worktrees.length === 0 ? (
                              <small>该会话没有成员仓库，未创建独立工作树。</small>
                            ) : (
                              lastFork.worktrees.map((worktree) => {
                                const project = projects.find(
                                  (item) => item.id === worktree.projectId,
                                )
                                return (
                                  <small key={worktree.projectId} className="mono">
                                    {project?.code ?? worktree.projectId} ·{' '}
                                    {worktree.branch ?? '无分支'} · {worktree.worktreePath}
                                  </small>
                                )
                              })
                            )}
                          </div>
                          <details className="studio-diagnostic">
                            <summary>派生诊断</summary>
                            <span>
                              记录截止点 throughSeq {lastFork.throughSeq} · 父会话{' '}
                              <code>{lastFork.parentId}</code>
                            </span>
                          </details>
                        </div>
                      ) : null}
                      {selected.archivedAt ? (
                        <p className="page-notice page-notice--warn">
                          该空间已归档（{formatDateTime(selected.archivedAt)}），仅供查看。
                        </p>
                      ) : null}

                      {diagramMembers.length > 0 ? (
                        <div className="studio-map">
                          <div className="studio-diagram" aria-label="项目交换路径">
                            <div>
                              {diagramMembers.map((member) => {
                                const project = projects.find((item) => item.id === member.projectId)
                                const active = focusMember?.projectId === member.projectId
                                return (
                                  <button
                                    type="button"
                                    key={member.projectId}
                                    className="studio-node"
                                    aria-pressed={active}
                                    title={`${project?.name ?? member.projectId} · ${targetLabelOf(member.target)}`}
                                    onClick={() => setFocusProjectId(member.projectId)}
                                  >
                                    <span className="studio-tile">
                                      <FolderGit2 size={18} />
                                    </span>
                                    <span className="stack flex">
                                      <b className="ellipsis">
                                        {project?.name ?? member.projectId}
                                        <small>　{project?.code ?? member.projectId}</small>
                                      </b>
                                      <small className="ellipsis">
                                        {targetLabelOf(member.target)} ·{' '}
                                        {member.treeMode === 'space'
                                          ? forkEnabled
                                            ? '独立工作树'
                                            : '独立工作树（后端未开启）'
                                          : '主工作树'}
                                      </small>
                                    </span>
                                    <i />
                                  </button>
                                )
                              })}
                            </div>
                            <svg
                              viewBox={`0 0 100 ${diagramCenter * 2}`}
                              preserveAspectRatio="none"
                              className="studio-wires"
                              style={{ '--line-height': `${diagramCenter * 2}px` } as CSSProperties}
                              aria-hidden="true"
                            >
                              {diagramMembers.map((member, index) => {
                                const y = index * diagramStep + diagramStep / 2
                                const line = `M0 ${y} H9 C55 ${y} 55 ${diagramCenter} 91 ${diagramCenter} H100`
                                return (
                                  <g
                                    key={member.projectId}
                                    className={focusMember?.projectId === member.projectId ? 'studio-selected' : undefined}
                                  >
                                    <path d={line} />
                                    <path d={line} pathLength={100} />
                                  </g>
                                )
                              })}
                            </svg>
                            <div className="studio-hub">
                              <FolderOpen size={54} strokeWidth={1.15} aria-hidden="true" />
                              <b className="mono">exchange</b>
                            </div>
                          </div>
                          <div
                            className="studio-route page-reveal"
                            key={focusMember?.projectId ?? 'none'}
                          >
                            <div className="between">
                              <h3>
                                <Workflow size={16} /> 当前成员交换详情
                              </h3>
                              <small>静态信息来自空间成员配置</small>
                            </div>
                            {focusMember ? (
                              <>
                                <div className="row">
                                  <span>
                                    {focusProject?.name ?? focusMember.projectId}{' '}
                                    <code>{focusProject?.code ?? focusMember.projectId}</code>
                                  </span>
                                  <span>
                                    <Users size={15} /> {targetLabelOf(focusMember.target)}
                                  </span>
                                  <span>
                                    <GitBranch size={15} /> {treeModeLabel(focusMember.treeMode)}
                                  </span>
                                </div>
                                {focusMember.treeMode === 'space' ? (
                                  focusMember.worktree ? (
                                    <div className="stack studio-worktree-line">
                                      <div className="row">
                                        <span>
                                          <FolderGit2 size={15} />{' '}
                                          <code>{focusMember.worktree.worktreePath}</code>
                                        </span>
                                      </div>
                                      <div className="row">
                                        <span>
                                          <GitBranch size={15} />{' '}
                                          <code>{focusMember.worktree.branch}</code>
                                        </span>
                                        <small>
                                          {focusMember.worktree.exists ? '工作树存在' : '工作树缺失'}
                                        </small>
                                      </div>
                                    </div>
                                  ) : (
                                    <small className="mono">独立工作树记录缺失</small>
                                  )
                                ) : null}
                                <details className="studio-diagnostic">
                                  <summary>冻结版本诊断</summary>
                                  <span>
                                    目标 {focusMember.target.kind}:{focusMember.target.id}@v
                                    {focusMember.target.version} · 空间 v{selected.version}
                                    {focusMember.worktree?.baseCommit
                                      ? ` · base ${focusMember.worktree.baseCommit.slice(0, 12)}`
                                      : ''}
                                  </span>
                                </details>
                              </>
                            ) : null}
                          </div>
                        </div>
                      ) : null}

                      <div className="between studio-members-title">
                        <h3>
                          项目与工作树 · {selected.members.length}
                          <small> · v{selected.version}</small>
                        </h3>
                        <button
                          type="button"
                          className="btn"
                          onClick={() => openEdit('members', 'manage')}
                          disabled={!!selected.archivedAt || removeBusy}
                          data-space-focus="manage"
                          title={selected.archivedAt ? '已归档的空间不可编辑' : '管理成员'}
                        >
                          <Users size={14} />
                          管理成员
                        </button>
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
                              <button
                                type="button"
                                className="studio-member"
                                key={member.projectId}
                                aria-pressed={focusMember?.projectId === member.projectId}
                                onClick={() => setFocusProjectId(member.projectId)}
                              >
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
                                    <GitBranch size={14} /> {treeModeLabel(member.treeMode)}
                                  </span>
                                  {member.treeMode === 'space' ? (
                                    member.worktree ? (
                                      <small className="mono studio-worktree-line">
                                        {member.worktree.worktreePath} · {member.worktree.branch} ·{' '}
                                        {member.worktree.exists ? '工作树存在' : '工作树缺失'}
                                      </small>
                                    ) : (
                                      <small className="mono">独立工作树记录缺失</small>
                                    )
                                  ) : null}
                                </div>
                              </button>
                            )
                          })}
                        </div>
                      )}

                      <div className="studio-remove">
                        <div
                          className={`studio-inline-feedback${removeError ? ' is-error' : ''}`}
                          role={removeError ? 'alert' : undefined}
                          aria-live="polite"
                        >
                          {removeError ? (
                            <>
                              <CircleAlert size={14} aria-hidden="true" />
                              <span>{removeError}</span>
                            </>
                          ) : (
                            <span>移除会归档空间；不会删除仓库、工作树或历史会话。</span>
                          )}
                        </div>
                        {removeConfirm ? (
                          <div className="studio-remove-confirm">
                            <div className="between studio-remove-confirm__head">
                              <b>移除并归档「{selected.name}」？</b>
                              <Pill tone="warn">v{selected.version}</Pill>
                            </div>
                            <p>
                              空间 ID <code>{selected.id}</code> · {selected.members.length}{' '}
                              个项目成员。移除后不再出现在空间列表，成员仓库与独立工作树不会被删除。
                            </p>
                            {boundConversations.length > 0 ? (
                              <div className="studio-remove-blocked" role="status">
                                <b>
                                  仍有 {boundConversations.length} 个会话绑定此空间，请先退出绑定再移除。
                                </b>
                                <details>
                                  <summary>查看绑定会话</summary>
                                  <div className="studio-remove-conversations">
                                    {boundConversations.map((item) => (
                                      <div key={item.conversation.id}>
                                        <span>
                                          <b>{item.conversation.title}</b>
                                          <small>
                                            {item.conversation.code} · {item.conversation.id}
                                          </small>
                                        </span>
                                        <button
                                          type="button"
                                          className="btn"
                                          onClick={() =>
                                            void actions.openConversation(item.conversation.id)
                                          }
                                        >
                                          打开会话
                                        </button>
                                      </div>
                                    ))}
                                  </div>
                                </details>
                              </div>
                            ) : (
                              <small className="studio-remove-check">
                                提交时服务端会再次核对是否仍有会话绑定。
                              </small>
                            )}
                            <div className="row studio-remove-confirm__actions">
                              <button
                                type="button"
                                className="btn"
                                onClick={() => {
                                  setRemoveConfirm(false)
                                  setRemoveError('')
                                  requestAnimationFrame(() =>
                                    mainRef.current
                                      ?.querySelector<HTMLElement>('[data-space-focus="remove"]')
                                      ?.focus(),
                                  )
                                }}
                                disabled={removeBusy}
                              >
                                取消
                              </button>
                              <button
                                type="button"
                                className="btn page-danger"
                                onClick={() => void removeSelectedSpace()}
                                disabled={removeBusy || boundConversations.length > 0}
                              >
                                {removeBusy ? (
                                  <Loader2 className="page-spin" size={14} />
                                ) : (
                                  <Trash2 size={14} />
                                )}
                                {removeBusy
                                  ? '移除中…'
                                  : boundConversations.length > 0
                                    ? `先解除 ${boundConversations.length} 个绑定`
                                    : '确认移除空间'}
                              </button>
                            </div>
                          </div>
                        ) : (
                          <button
                            type="button"
                            className="btn page-danger"
                            onClick={() => {
                              setRemoveConfirm(true)
                              setRemoveError('')
                            }}
                            disabled={removeBusy}
                            data-space-focus="remove"
                          >
                            <Trash2 size={14} />
                            移除空间
                          </button>
                        )}
                      </div>
                    </>
                  ) : null}

                  {!loading && !loadError && !selected ? (
                    <div className="studio-none">
                      <Boxes size={44} />
                      <h3>创建协作空间</h3>
                      <p>选择交换目录，为多个项目指定成员目标和工作树模式。</p>
                      <button
                        type="button"
                        className="btn primary"
                        onClick={openCreate}
                        data-space-focus="create"
                      >
                        <Plus size={15} />
                        新建空间
                      </button>
                    </div>
                  ) : null}

                  {legacyList.length > 0 ? (
                    <details className="page-legacy" open={loadError ? true : undefined}>
                      <summary>
                        <span>旧版空间（只读）· {legacyList.length}</span>
                        <ChevronRight size={14} aria-hidden="true" />
                      </summary>
                      {loadError ? (
                        <p className="page-notice page-notice--warn">
                          新版空间列表暂时不可用，以下仅展示旧版只读记录。
                        </p>
                      ) : (
                        <p className="page-muted">
                          来自旧版的空间记录；新版会话绑定请使用上方协作空间。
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
                    </details>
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
