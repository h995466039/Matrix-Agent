import { useCallback, useEffect, useMemo, useState, type FormEvent } from 'react'
import {
  ArrowLeft,
  ChevronDown,
  Clock,
  History,
  Loader2,
  MessageSquare,
  Play,
  Plus,
  RefreshCw,
  RotateCcw,
  Search,
  Settings,
  Workflow,
  X,
} from 'lucide-react'
import {
  createStudioAutomation,
  listLegacySpaces,
  listStudioAutomationRuns,
  listStudioAutomations,
  runStudioAutomation,
  type P1AutomationItem,
  type P1AutomationRun,
  type P1AutomationSchedule,
  type P1CreateAutomationBody,
  type P1LegacySpace,
  type P1TargetKey,
} from '../../features/studio/p1/p1Api'
import { useStudio, useStudioActions } from '../store'
import { errorText, targetInitials, targetKeyOf } from '../types'
import {
  ErrorLine,
  LoadingLine,
  PageDialog,
  Pill,
  formatDateTime,
  useIdempotencyKey,
} from './ui'

const SCHEDULE_OPTIONS: Array<{ value: P1AutomationSchedule; label: string }> = [
  { value: 'weekdays', label: '工作日' },
  { value: 'daily', label: '每天' },
  { value: 'weekly', label: '每周' },
  { value: 'hourly', label: '每小时' },
  { value: 'manual', label: '仅手动' },
]

const WEEKDAY_OPTIONS = ['周日', '周一', '周二', '周三', '周四', '周五', '周六']
const AT_PATTERN = /^([01]\d|2[0-3]):[0-5]\d$/

function browserTimeZone(): string {
  try {
    return Intl.DateTimeFormat().resolvedOptions().timeZone || 'Asia/Shanghai'
  } catch {
    return 'Asia/Shanghai'
  }
}

function scheduleText(
  schedule: P1AutomationSchedule | string,
  at: string,
  weekday?: number | null,
): string {
  if (schedule === 'manual') return '仅手动'
  if (schedule === 'hourly') {
    const minute = Number.parseInt(at.slice(3, 5), 10)
    return `每小时第 ${Number.isFinite(minute) ? minute : 0} 分`
  }
  if (schedule === 'weekly') {
    return `每${WEEKDAY_OPTIONS[weekday ?? 1] ?? '周一'} ${at}`
  }
  const label = SCHEDULE_OPTIONS.find((option) => option.value === schedule)?.label ?? schedule
  return `${label} ${at}`
}

function automationRunLabel(state: string): string {
  if (state === 'previewed') return '试运行'
  if (state === 'completed') return '已完成'
  if (state === 'skipped_precheck') return '已跳过'
  if (state === 'failed') return '失败'
  if (state === 'running') return '运行中'
  return state
}

function automationRunDataState(state: string): string {
  if (state === 'completed') return '成功'
  if (state === 'previewed') return '试运行'
  if (state === 'skipped_precheck') return '已跳过'
  if (state === 'failed') return '失败'
  return state
}

export default function AutomationsPage() {
  const actions = useStudioActions()
  const targets = useStudio((s) => s.targets)
  const projects = useStudio((s) => s.projects)
  const storeSpaces = useStudio((s) => s.spaces)
  const capabilities = useStudio((s) => s.capabilities)
  const automationsEnabled = capabilities?.features?.automations !== false

  const [items, setItems] = useState<P1AutomationItem[]>([])
  const [loading, setLoading] = useState(true)
  const [loadError, setLoadError] = useState('')
  const [query, setQuery] = useState('')
  const [filter, setFilter] = useState<'all' | 'active' | 'paused' | 'manual'>('all')
  const [legacySpaces, setLegacySpaces] = useState<P1LegacySpace[]>([])
  const [selectedId, setSelectedId] = useState<string | null>(null)

  const [runs, setRuns] = useState<P1AutomationRun[]>([])
  const [runsLoading, setRunsLoading] = useState(false)
  const [runsError, setRunsError] = useState('')
  const [runsTick, setRunsTick] = useState(0)

  const [showForm, setShowForm] = useState(false)
  const [createBusy, setCreateBusy] = useState(false)
  const [formError, setFormError] = useState('')
  const [fName, setFName] = useState('')
  const [fInstruction, setFInstruction] = useState('')
  const [fOwnerKey, setFOwnerKey] = useState('')
  const [fSpaceId, setFSpaceId] = useState('')
  const [fProjectIds, setFProjectIds] = useState<string[]>([])
  const [fSchedule, setFSchedule] = useState<P1AutomationSchedule>('weekdays')
  const [fAt, setFAt] = useState('09:30')
  const [fWeekday, setFWeekday] = useState('1')
  const [fTimeZone, setFTimeZone] = useState(browserTimeZone)
  const [fPrecheck, setFPrecheck] = useState('')
  const [fTimeout, setFTimeout] = useState('60')
  const [fReuse, setFReuse] = useState(true)
  const [fEnabled, setFEnabled] = useState(true)
  const createKeys = useIdempotencyKey('p1-automation')

  const [runBusy, setRunBusy] = useState('')
  const [runError, setRunError] = useState('')
  const runKeys = useIdempotencyKey('p1-automation-run')

  const load = useCallback(
    async (quiet = false) => {
      if (!quiet) setLoading(true)
      try {
        const result = await listStudioAutomations()
        setItems(Array.isArray(result.items) ? result.items : [])
        setLoadError('')
      } catch (caught) {
        const message = errorText(caught)
        setLoadError(message)
        if (!quiet) actions.showToast('加载自动化失败', message, 'error')
      } finally {
        if (!quiet) setLoading(false)
      }
    },
    [actions],
  )

  useEffect(() => {
    void load()
    let cancelled = false
    listLegacySpaces()
      .then((result) => {
        if (!cancelled) setLegacySpaces(Array.isArray(result.items) ? result.items : [])
      })
      .catch(() => {
        // Fallback to bootstrap spaces from the store.
      })
    return () => {
      cancelled = true
    }
  }, [load])

  const spaceOptions = useMemo(() => {
    const map = new Map<string, P1LegacySpace>()
    for (const space of storeSpaces) {
      map.set(space.id, { id: space.id, name: space.name, projectIds: space.projectIds })
    }
    for (const space of legacySpaces) map.set(space.id, space)
    return [...map.values()]
  }, [storeSpaces, legacySpaces])

  const targetName = useCallback(
    (target?: P1TargetKey | null): string => {
      if (!target) return '—'
      const found = targets.find(
        (item) =>
          item.kind === target.kind && item.id === target.id && item.version === target.version,
      )
      return found?.name ?? `${target.kind}:${target.id}@v${target.version}`
    },
    [targets],
  )

  const spaceName = useCallback(
    (id?: string | null): string => {
      if (!id) return '未绑定空间'
      return spaceOptions.find((space) => space.id === id)?.name ?? id
    },
    [spaceOptions],
  )

  const projectName = useCallback(
    (id: string): string => projects.find((project) => project.id === id)?.name ?? id,
    [projects],
  )

  const projectCode = useCallback(
    (id: string): string => projects.find((project) => project.id === id)?.code ?? id,
    [projects],
  )

  const defaultOwnerKey = useMemo(() => {
    const preferred =
      targets.find((target) => target.kind === 'bot') ??
      targets.find((target) => target.kind === 'agent') ??
      targets[0]
    return preferred ? targetKeyOf(preferred) : ''
  }, [targets])

  const visible = useMemo(() => {
    const term = query.trim().toLowerCase()
    return items.filter((item) => {
      if (filter === 'active' && !item.enabled) return false
      if (filter === 'paused' && item.enabled) return false
      if (filter === 'manual' && item.schedule !== 'manual') return false
      if (!term) return true
      const space = spaceOptions.find((option) => option.id === item.spaceId)?.name ?? item.spaceId ?? ''
      const projectNames = item.projectIds
        .map((id) => projects.find((project) => project.id === id)?.name ?? id)
        .join(' ')
      return [
        item.name,
        item.instruction,
        targetName(item.owner),
        space,
        projectNames,
        item.schedule,
        item.timeZone,
      ]
        .join(' ')
        .toLowerCase()
        .includes(term)
    })
  }, [items, query, filter, spaceOptions, projects, targetName])

  const selected = useMemo(
    () => visible.find((item) => item.id === selectedId) ?? visible[0] ?? null,
    [visible, selectedId],
  )

  const selectedIdResolved = selected?.id ?? null
  useEffect(() => {
    let cancelled = false
    if (!selectedIdResolved) {
      setRuns([])
      setRunsError('')
      setRunsLoading(false)
      return
    }
    setRunsLoading(true)
    setRunsError('')
    listStudioAutomationRuns(selectedIdResolved)
      .then((result) => {
        if (!cancelled) setRuns(Array.isArray(result.items) ? result.items : [])
      })
      .catch((caught) => {
        if (!cancelled) {
          setRuns([])
          setRunsError(errorText(caught))
        }
      })
      .finally(() => {
        if (!cancelled) setRunsLoading(false)
      })
    return () => {
      cancelled = true
    }
  }, [selectedIdResolved, runsTick])

  const formSpace = spaceOptions.find((space) => space.id === fSpaceId) ?? null
  const formProjectOptions = useMemo(() => {
    if (formSpace) {
      return (formSpace.projectIds ?? []).map((id) => {
        const project = projects.find((item) => item.id === id)
        return { id, name: project?.name ?? id, code: project?.code ?? id }
      })
    }
    return projects.map((project) => ({ id: project.id, name: project.name, code: project.code }))
  }, [formSpace, projects])

  const openCreate = () => {
    setShowForm(true)
    setFormError('')
    setFName('')
    setFInstruction('')
    setFOwnerKey(defaultOwnerKey)
    setFSpaceId('')
    setFProjectIds([])
    setFSchedule('weekdays')
    setFAt('09:30')
    setFWeekday('1')
    setFTimeZone(browserTimeZone())
    setFPrecheck('')
    setFTimeout('60')
    setFReuse(true)
    setFEnabled(true)
  }

  const changeFormSpace = (nextId: string) => {
    setFSpaceId(nextId)
    const space = spaceOptions.find((item) => item.id === nextId)
    setFProjectIds(space ? [...(space.projectIds ?? [])] : [])
  }

  async function submitCreate(event: FormEvent<HTMLFormElement>) {
    event.preventDefault()
    if (createBusy) return
    if (!automationsEnabled) {
      setFormError('当前后端未开启自动化能力。')
      return
    }
    const nameValue = fName.trim()
    const instructionValue = fInstruction.trim()
    if (!nameValue || nameValue.length > 120) {
      setFormError('请填写 1 到 120 个字符的任务名称。')
      return
    }
    if (!instructionValue || instructionValue.length > 4000) {
      setFormError('请填写 1 到 4000 个字符的执行指令。')
      return
    }
    const ownerTarget = targets.find((target) => targetKeyOf(target) === fOwnerKey)
    if (!ownerTarget) {
      setFormError('请选择执行对象。')
      return
    }
    const atValue = fAt.trim()
    if (!AT_PATTERN.test(atValue)) {
      setFormError('执行时间必须为 HH:MM（24 小时制）。')
      return
    }
    const zoneValue = fTimeZone.trim()
    if (!zoneValue) {
      setFormError('请填写 IANA 时区，例如 Asia/Shanghai。')
      return
    }
    const timeoutValue = Number.parseInt(fTimeout, 10)
    if (!Number.isFinite(timeoutValue) || timeoutValue < 1 || timeoutValue > 3600) {
      setFormError('超时时间必须在 1–3600 秒之间。')
      return
    }
    let weekdayValue: number | undefined
    if (fSchedule === 'weekly') {
      const parsed = Number.parseInt(fWeekday, 10)
      if (!Number.isFinite(parsed) || parsed < 0 || parsed > 7) {
        setFormError('每周执行必须选择 0–7 之间的星期（0 为周日）。')
        return
      }
      weekdayValue = parsed
    }
    if (
      formSpace &&
      fProjectIds.some((id) => !(formSpace.projectIds ?? []).includes(id))
    ) {
      setFormError('所选项目必须属于已选的协作空间。')
      return
    }
    const precheckValue = fPrecheck.trim()
    const payload: P1CreateAutomationBody = {
      name: nameValue,
      owner: { kind: ownerTarget.kind, id: ownerTarget.id, version: ownerTarget.version },
      instruction: instructionValue,
      schedule: fSchedule,
      at: atValue,
      ...(fSchedule === 'weekly' ? { weekday: weekdayValue } : {}),
      timeZone: zoneValue,
      enabled: fEnabled,
      reuse: fReuse,
      timeout: timeoutValue,
      ...(formSpace ? { spaceId: formSpace.id } : {}),
      projectIds: fProjectIds,
      ...(precheckValue ? { precheck: { command: precheckValue } } : {}),
    }
    setCreateBusy(true)
    setFormError('')
    try {
      const result = await createStudioAutomation(
        payload,
        createKeys.keyFor(JSON.stringify(payload)),
      )
      createKeys.reset()
      const item = result.item
      actions.showToast(
        '定时任务已创建',
        `${item.name} · 下次运行 ${formatDateTime(item.nextRunAt)}`,
        'ok',
      )
      setShowForm(false)
      setFilter('all')
      setQuery('')
      setSelectedId(item.id)
      await load(true)
      setRunsTick((tick) => tick + 1)
    } catch (caught) {
      const message = errorText(caught)
      setFormError(message)
      actions.showToast('创建失败', message, 'error')
    } finally {
      setCreateBusy(false)
    }
  }

  async function runAutomation(item: P1AutomationItem, dryRun: boolean) {
    if (runBusy) return
    setRunBusy(`${item.id}:${dryRun ? 'dry' : 'formal'}`)
    setRunError('')
    try {
      const body = { expectedVersion: item.version, dryRun }
      const result = await runStudioAutomation(
        item.id,
        body,
        runKeys.keyFor(JSON.stringify([item.id, body])),
      )
      runKeys.reset()
      actions.showToast(
        dryRun ? '试运行完成（预览记录）' : '已触发正式运行',
        `${result.runId} · ${automationRunLabel(result.state)}${result.error ? ` · ${result.error}` : ''}`,
        result.error ? 'warn' : 'ok',
      )
      setSelectedId(item.id)
      setRunsTick((tick) => tick + 1)
      await load(true)
    } catch (caught) {
      const message = errorText(caught)
      setRunError(message)
      actions.showToast(dryRun ? '试运行失败' : '正式运行失败', message, 'error')
      if ((caught as { status?: number }).status === 409) void load(true)
    } finally {
      setRunBusy('')
    }
  }

  const enabledCount = items.filter((item) => item.enabled).length

  return (
    <PageDialog className="preferences work-area">
      <div className="modal-body">
        <div className="prefs-shell">
          <nav className="work-rail" aria-label="任务导航">
            <button
              type="button"
              className="work-return"
              title="返回工作区"
              onClick={actions.closePage}
            >
              <ArrowLeft size={16} />
              <span>返回工作区</span>
              <kbd>Esc</kbd>
            </button>
            <div className="work-top">
              <button
                type="button"
                title="编排"
                onClick={() => actions.openPage('orchestration')}
              >
                <Workflow size={18} />
                <span>编排</span>
              </button>
              <button
                type="button"
                title="自动化"
                aria-current="true"
                onClick={() => setShowForm(false)}
              >
                <Clock size={18} />
                <span>自动化</span>
              </button>
            </div>
            <div className="work-feed">
              <h3>定时任务</h3>
              {items.slice(0, 8).map((item) => (
                <button
                  type="button"
                  key={item.id}
                  title={item.name}
                  aria-current={selected?.id === item.id ? 'true' : undefined}
                  onClick={() => {
                    setSelectedId(item.id)
                    setShowForm(false)
                  }}
                >
                  <Clock size={15} />
                  <span className="flex stack">
                    <b className="ellipsis">{item.name}</b>
                    <small className="ellipsis">
                      {item.enabled ? scheduleText(item.schedule, item.at, item.weekday) : '已停用'} ·{' '}
                      {targetName(item.owner)}
                    </small>
                  </span>
                </button>
              ))}
              {items.length === 0 ? <h3>暂无任务</h3> : null}
            </div>
            <button type="button" title="打开设置" onClick={() => actions.openSettings('look')}>
              <Settings size={17} />
              <span>设置</span>
            </button>
          </nav>

          <div className="prefs-main">
            <header className="between">
              <h2 id="prefTitle">自动化</h2>
              <button
                type="button"
                className="icon"
                aria-label="关闭自动化"
                title="关闭自动化"
                onClick={actions.closePage}
              >
                <X size={18} />
              </button>
            </header>
            <div id="prefContent" data-page="automations">
              <div className="dt-pref" data-dt-pref="automations">
                <div className="dt-wrap ow-toolbar page-auto-toolbar">
                  <label className="page-search">
                    <Search size={15} />
                    <input
                      type="search"
                      value={query}
                      onChange={(event) => setQuery(event.target.value)}
                      placeholder="搜索名称、项目、指令或执行对象"
                      aria-label="搜索定时任务"
                    />
                  </label>
                  <select
                    value={filter}
                    onChange={(event) =>
                      setFilter(event.target.value as 'all' | 'active' | 'paused' | 'manual')
                    }
                    aria-label="筛选任务"
                  >
                    <option value="all">全部任务</option>
                    <option value="active">已启用</option>
                    <option value="paused">已停用</option>
                    <option value="manual">仅手动</option>
                  </select>
                  <button
                    type="button"
                    className="icon"
                    aria-label="刷新定时任务"
                    title="刷新定时任务"
                    onClick={() => void load()}
                    disabled={loading}
                  >
                    <RefreshCw size={15} className={loading ? 'page-spin' : undefined} />
                  </button>
                  <button
                    type="button"
                    className="btn primary"
                    onClick={openCreate}
                    disabled={!automationsEnabled || showForm}
                  >
                    <Plus size={14} />
                    新建定时任务
                  </button>
                </div>
                <small className="ow-caption">
                  {enabledCount} / {items.length} 个已启用 · 时区 {browserTimeZone()} ·
                  试运行只产生预览记录，正式运行会校验权限并记录历史
                </small>

                {!automationsEnabled ? (
                  <p className="page-notice page-notice--warn" role="status">
                    当前后端未开启自动化能力（capabilities.automations=false）。
                  </p>
                ) : null}

                {showForm ? (
                  <form
                    className="cat-form page-form-card page-auto-form"
                    onSubmit={submitCreate}
                    autoComplete="off"
                  >
                    <div className="between">
                      <h3>新建定时任务</h3>
                      <button
                        type="button"
                        className="icon"
                        aria-label="收起表单"
                        title="收起表单"
                        onClick={() => {
                          setShowForm(false)
                          setFormError('')
                        }}
                        disabled={createBusy}
                      >
                        <X size={16} />
                      </button>
                    </div>
                    {formError ? (
                      <p className="cat-notice warn" role="alert">
                        {formError}
                      </p>
                    ) : null}
                    <div className="cat-pair">
                      <label className="cat-field">
                        <span>名称</span>
                        <input
                          value={fName}
                          onChange={(event) => setFName(event.target.value)}
                          maxLength={120}
                          required
                          placeholder="例如 每日构建检查"
                          disabled={createBusy}
                        />
                      </label>
                      <label className="cat-field">
                        <span>执行对象</span>
                        <select
                          value={fOwnerKey}
                          onChange={(event) => setFOwnerKey(event.target.value)}
                          disabled={createBusy}
                        >
                          {targets.length === 0 ? (
                            <option value="">没有可用目标</option>
                          ) : null}
                          {targets.map((target) => (
                            <option key={targetKeyOf(target)} value={targetKeyOf(target)}>
                              {target.name} · {target.kind}
                            </option>
                          ))}
                        </select>
                      </label>
                    </div>
                    <div className="cat-pair">
                      <label className="cat-field">
                        <span>协作空间（可选）</span>
                        <select
                          value={fSpaceId}
                          onChange={(event) => changeFormSpace(event.target.value)}
                          disabled={createBusy}
                        >
                          <option value="">不绑定空间</option>
                          {spaceOptions.map((space) => (
                            <option key={space.id} value={space.id}>
                              {space.name || space.id}
                            </option>
                          ))}
                        </select>
                      </label>
                      <div className="cat-field">
                        <span>执行范围（项目）</span>
                        <div className="page-inline-checks" role="group" aria-label="执行范围（项目）">
                          {formProjectOptions.length === 0 ? (
                            <small>没有可选项目</small>
                          ) : (
                            formProjectOptions.map((project) => (
                              <label className="cat-check" key={project.id}>
                                <input
                                  type="checkbox"
                                  checked={fProjectIds.includes(project.id)}
                                  disabled={createBusy}
                                  onChange={(event) =>
                                    setFProjectIds((current) =>
                                      event.target.checked
                                        ? current.includes(project.id)
                                          ? current
                                          : [...current, project.id]
                                        : current.filter((id) => id !== project.id),
                                    )
                                  }
                                />
                                {project.name} <small>{project.code}</small>
                              </label>
                            ))
                          )}
                        </div>
                      </div>
                    </div>
                    <div className="cat-triple">
                      <label className="cat-field">
                        <span>重复周期</span>
                        <select
                          value={fSchedule}
                          onChange={(event) =>
                            setFSchedule(event.target.value as P1AutomationSchedule)
                          }
                          disabled={createBusy}
                        >
                          {SCHEDULE_OPTIONS.map((option) => (
                            <option key={option.value} value={option.value}>
                              {option.label}
                            </option>
                          ))}
                        </select>
                      </label>
                      {fSchedule === 'weekly' ? (
                        <label className="cat-field">
                          <span>执行日</span>
                          <select
                            value={fWeekday}
                            onChange={(event) => setFWeekday(event.target.value)}
                            disabled={createBusy}
                          >
                            {WEEKDAY_OPTIONS.map((label, index) => (
                              <option key={label} value={String(index)}>
                                {label}
                              </option>
                            ))}
                            <option value="7">周日（7）</option>
                          </select>
                        </label>
                      ) : (
                        <label className="cat-field">
                          <span>时区（IANA）</span>
                          <input
                            value={fTimeZone}
                            onChange={(event) => setFTimeZone(event.target.value)}
                            placeholder="Asia/Shanghai"
                            maxLength={64}
                            required
                            disabled={createBusy}
                          />
                        </label>
                      )}
                      <label className="cat-field">
                        <span>{fSchedule === 'hourly' ? '每小时第几分（HH:MM）' : '执行时间（HH:MM）'}</span>
                        <input
                          type="time"
                          value={fAt}
                          onChange={(event) => setFAt(event.target.value)}
                          required
                          disabled={createBusy || fSchedule === 'manual'}
                        />
                      </label>
                    </div>
                    {fSchedule === 'weekly' ? (
                      <label className="cat-field">
                        <span>时区（IANA）</span>
                        <input
                          value={fTimeZone}
                          onChange={(event) => setFTimeZone(event.target.value)}
                          placeholder="Asia/Shanghai"
                          maxLength={64}
                          required
                          disabled={createBusy}
                        />
                      </label>
                    ) : null}
                    <label className="cat-field">
                      <span>执行指令</span>
                      <textarea
                        rows={3}
                        maxLength={4000}
                        required
                        value={fInstruction}
                        onChange={(event) => setFInstruction(event.target.value)}
                        placeholder="描述执行步骤和期望的输出"
                        disabled={createBusy}
                      />
                    </label>
                    <div className="cat-pair">
                      <label className="cat-field">
                        <span>预检命令（可选）</span>
                        <input
                          value={fPrecheck}
                          onChange={(event) => setFPrecheck(event.target.value)}
                          maxLength={1000}
                          placeholder="例如 git diff --quiet"
                          disabled={createBusy}
                        />
                      </label>
                      <label className="cat-field">
                        <span>超时（秒，1–3600）</span>
                        <input
                          type="number"
                          min={1}
                          max={3600}
                          step={1}
                          value={fTimeout}
                          onChange={(event) => setFTimeout(event.target.value)}
                          required
                          disabled={createBusy}
                        />
                      </label>
                    </div>
                    <div className="page-inline-checks">
                      <label className="cat-check">
                        <input
                          type="checkbox"
                          checked={fEnabled}
                          onChange={(event) => setFEnabled(event.target.checked)}
                          disabled={createBusy}
                        />
                        启用任务
                      </label>
                      <label className="cat-check">
                        <input
                          type="checkbox"
                          checked={fReuse}
                          onChange={(event) => setFReuse(event.target.checked)}
                          disabled={createBusy}
                        />
                        复用上次会话（执行对象与项目范围一致时）
                      </label>
                    </div>
                    <small className="muted">
                      预检命令退出码为 0 才继续；失败或超时记为「已跳过」，不会启动新回合。手动试运行跳过预检。
                    </small>
                    <div className="cat-footer">
                      <button
                        type="button"
                        className="btn"
                        onClick={() => {
                          setShowForm(false)
                          setFormError('')
                        }}
                        disabled={createBusy}
                      >
                        取消
                      </button>
                      <button
                        type="submit"
                        className="btn primary"
                        disabled={createBusy || targets.length === 0}
                      >
                        {createBusy ? <Loader2 className="page-spin" size={14} /> : null}
                        {createBusy ? '创建中…' : '创建任务'}
                      </button>
                    </div>
                  </form>
                ) : null}

                {loadError ? (
                  <p className="cat-notice warn" role="alert">
                    加载失败：{loadError}{' '}
                    <button type="button" className="btn" onClick={() => void load()}>
                      重试
                    </button>
                  </p>
                ) : null}

                {loading && items.length === 0 ? <LoadingLine label="加载定时任务…" /> : null}

                {!loading && visible.length === 0 ? (
                  <div className="dt-blank">
                    <Clock size={24} />
                    <span>
                      {items.length > 0
                        ? '没有匹配的定时任务，请调整搜索或筛选。'
                        : '暂无定时任务。新建一个任务，按工作日、每天、每周或每小时自动执行指令。'}
                    </span>
                    {items.length === 0 && automationsEnabled ? (
                      <button type="button" className="btn primary" onClick={openCreate}>
                        <Plus size={14} />
                        新建定时任务
                      </button>
                    ) : null}
                  </div>
                ) : null}

                {visible.length > 0 ? (
                  <div className="dt-table ow-task-list page-auto-list">
                    {visible.map((item) => {
                      const current = selected?.id === item.id
                      return (
                        <div
                          className={`dt-item ow-task ${current ? 'dt-selected' : ''}`}
                          key={item.id}
                        >
                          <button
                            type="button"
                            className="dt-task"
                            aria-pressed={current}
                            onClick={() => {
                              setSelectedId(item.id)
                              setShowForm(false)
                            }}
                          >
                            <span className="dt-user">{targetInitials(item.name)}</span>
                            <span className="dt-stack dt-grow">
                              <b className="ellipsis" title={item.name}>
                                {item.name}
                              </b>
                              <small className="ellipsis">
                                {targetName(item.owner)} · {spaceName(item.spaceId)}
                                {item.projectIds.length > 0
                                  ? ` · ${item.projectIds.map(projectCode).join(' + ')}`
                                  : ''}
                              </small>
                            </span>
                            <span className="dt-stack dt-trigger">
                              <span>{scheduleText(item.schedule, item.at, item.weekday)}</span>
                              <small>下次 {formatDateTime(item.nextRunAt)}</small>
                            </span>
                            <span className="dt-stack ow-outcome">
                              <span data-dt-state={item.enabled ? '已启用' : '已暂停'}>
                                {item.enabled ? '已启用' : '已停用'}
                              </span>
                              <small>
                                {item.lastRunAt
                                  ? `上次 ${formatDateTime(item.lastRunAt)}`
                                  : '未运行'}
                              </small>
                            </span>
                          </button>
                          <div className="dt-head">
                            <button
                              type="button"
                              className="btn"
                              onClick={() => void runAutomation(item, true)}
                              disabled={!!runBusy}
                              title="手动试运行跳过预检，只产生预览记录"
                            >
                              {runBusy === `${item.id}:dry` ? (
                                <Loader2 className="page-spin" size={13} />
                              ) : (
                                <Play size={13} />
                              )}
                              {runBusy === `${item.id}:dry` ? '试运行中…' : '试运行'}
                            </button>
                          </div>
                        </div>
                      )
                    })}
                  </div>
                ) : null}

                {selected ? (
                  <section className="ow-rule-detail page-auto-detail">
                    <div className="dt-heading dt-wrap">
                      <Clock size={16} />
                      <b className="dt-grow">{selected.name}</b>
                      <Pill tone={selected.enabled ? 'ok' : 'muted'}>
                        {selected.enabled ? '已启用' : '已停用'}
                      </Pill>
                      <Pill tone={selected.schedule === 'manual' ? 'muted' : 'info'}>
                        {scheduleText(selected.schedule, selected.at, selected.weekday)}
                      </Pill>
                    </div>
                    <div className="dt-detail ow-rule-info">
                      <div className="dt-wrap">
                        <b>{targetName(selected.owner)}</b>
                        <small className="dt-grow">
                          {spaceName(selected.spaceId)} ·{' '}
                          {selected.projectIds.length > 0
                            ? selected.projectIds.map(projectName).join('、')
                            : '未关联项目'}
                        </small>
                        <small>{selected.reuse ? '复用上次会话' : '每次新会话'}</small>
                      </div>
                      <div className="dt-prose">{selected.instruction}</div>
                      <div className="page-auto-dates">
                        <span>周期：{scheduleText(selected.schedule, selected.at, selected.weekday)}</span>
                        <span>时区：{selected.timeZone}</span>
                        <span>下次运行：{formatDateTime(selected.nextRunAt)}</span>
                        <span>上次运行：{formatDateTime(selected.lastRunAt)}</span>
                      </div>
                      <div className="dt-wrap ow-simulate">
                        <div className="dt-stack dt-grow">
                          <small>
                            {selected.precheck?.command
                              ? `预检 · ${selected.precheck.command} · ${selected.precheck.timeout ?? selected.timeout} 秒超时`
                              : '未设置预检'}
                          </small>
                          <small>
                            超时 {selected.timeout} 秒 · 定义 v{selected.version} · {selected.id}
                          </small>
                        </div>
                        <button
                          type="button"
                          className="btn"
                          onClick={() => void runAutomation(selected, true)}
                          disabled={!!runBusy || !automationsEnabled}
                          title="试运行跳过预检，只产生预览记录"
                        >
                          {runBusy === `${selected.id}:dry` ? (
                            <Loader2 className="page-spin" size={14} />
                          ) : (
                            <Play size={14} />
                          )}
                          {runBusy === `${selected.id}:dry` ? '试运行中…' : '试运行'}
                        </button>
                        <button
                          type="button"
                          className="btn primary"
                          onClick={() => void runAutomation(selected, false)}
                          disabled={!!runBusy || !automationsEnabled}
                          title="正式运行会核对权限、执行预检并记录会话"
                        >
                          {runBusy === `${selected.id}:formal` ? (
                            <Loader2 className="page-spin" size={14} />
                          ) : (
                            <RotateCcw size={14} />
                          )}
                          {runBusy === `${selected.id}:formal` ? '运行中…' : '正式运行'}
                        </button>
                      </div>
                    </div>
                    {runError ? <ErrorLine message={runError} /> : null}

                    <div className="dt-heading">
                      <History size={16} />
                      <b>运行记录</b>
                      <small>{runs.length} 条</small>
                      <span className="dt-grow" />
                      <button
                        type="button"
                        className="icon"
                        aria-label="刷新运行记录"
                        title="刷新运行记录"
                        onClick={() => setRunsTick((tick) => tick + 1)}
                        disabled={runsLoading}
                      >
                        <RefreshCw
                          size={14}
                          className={runsLoading ? 'page-spin' : undefined}
                        />
                      </button>
                    </div>

                    {runsError ? (
                      <p className="cat-notice warn" role="alert">
                        读取运行记录失败：{runsError}{' '}
                        <button
                          type="button"
                          className="btn"
                          onClick={() => setRunsTick((tick) => tick + 1)}
                        >
                          重试
                        </button>
                      </p>
                    ) : null}
                    {runsLoading && runs.length === 0 ? (
                      <LoadingLine label="加载运行记录…" />
                    ) : null}
                    {!runsLoading && !runsError && runs.length === 0 ? (
                      <small className="muted">
                        暂无运行记录。试运行只产生预览记录；正式运行会按定义触发并记录对应会话。
                      </small>
                    ) : null}

                    {runs.length > 0 ? (
                      <div className="dt-table ow-records">
                        {runs.map((run, index) => (
                          <details
                            className="dt-run ow-record"
                            key={run.runId}
                            open={index === 0}
                          >
                            <summary>
                              <ChevronDown size={13} />
                              <span data-dt-state={automationRunDataState(run.state)}>
                                {automationRunLabel(run.state)}
                              </span>
                              <span className="dt-grow ellipsis">
                                #{run.runId} · {run.trigger || 'manual'} ·{' '}
                                {formatDateTime(run.startedAt ?? run.createdAt)}
                              </span>
                              <time>{formatDateTime(run.createdAt)}</time>
                            </summary>
                            <div className="ow-record-body">
                              <div className="page-auto-dates">
                                <span>定义 v{run.definitionVersion ?? '—'}</span>
                                {run.reused ? <span>复用上次会话</span> : null}
                                {run.conversationId ? (
                                  <span>会话 {run.conversationId}</span>
                                ) : null}
                                {run.scheduledAt ? (
                                  <span>计划时刻 {formatDateTime(run.scheduledAt)}</span>
                                ) : null}
                              </div>
                              {run.precheckResult ? (
                                <div className="ow-console">
                                  {`预检 · exit ${run.precheckResult.exitCode ?? '—'}${
                                    run.precheckResult.timedOut ? ' · 超时' : ''
                                  }${
                                    typeof run.precheckResult.durationMs === 'number'
                                      ? ` · ${run.precheckResult.durationMs} ms`
                                      : ''
                                  }`}
                                </div>
                              ) : null}
                              {run.error ? (
                                <p className="page-notice page-notice--error">
                                  {run.error}
                                </p>
                              ) : null}
                              <div className="dt-wrap">
                                <button
                                  type="button"
                                  className="btn"
                                  onClick={() => void runAutomation(selected, true)}
                                  disabled={!!runBusy || !automationsEnabled}
                                >
                                  <RotateCcw size={14} />
                                  再次试运行
                                </button>
                                {run.conversationId ? (
                                  <button
                                    type="button"
                                    className="btn"
                                    onClick={() => actions.openConversation(run.conversationId!)}
                                  >
                                    <MessageSquare size={14} />
                                    打开会话
                                  </button>
                                ) : null}
                              </div>
                            </div>
                          </details>
                        ))}
                      </div>
                    ) : null}
                  </section>
                ) : null}
              </div>
            </div>
          </div>
        </div>
      </div>
    </PageDialog>
  )
}
