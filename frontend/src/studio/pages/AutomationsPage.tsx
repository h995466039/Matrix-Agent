import { useCallback, useEffect, useMemo, useRef, useState, type FormEvent } from 'react'
import {
  ArrowLeft,
  ChevronDown,
  Clock,
  History,
  Loader2,
  MessageSquare,
  Pencil,
  Play,
  Plus,
  RefreshCw,
  RotateCcw,
  Search,
  Settings,
  Trash2,
  Workflow,
  X,
} from 'lucide-react'
import {
  createStudioAutomation,
  listLegacySpaces,
  listStudioAutomationRuns,
  listStudioAutomations,
  request,
  runStudioAutomation,
  type P1AutomationItem,
  type P1AutomationRun,
  type P1AutomationSchedule,
  type P1CreateAutomationBody,
  type P1LegacySpace,
  type P1SessionPermissionMode,
  type P1TargetKey,
} from '../../features/studio/p1/p1Api'
import { SESSION_PERMISSION_MODES, sessionPermissionMeta } from '../conversation/permissionModel'
import { useStudio, useStudioActions } from '../store'
import { errorText, targetInitials, targetKeyOf } from '../types'
import {
  ErrorLine,
  LoadingLine,
  PageDialog,
  Pill,
  PrefSwitch,
  formatDateTime,
  pageWrite,
  useIdempotencyKey,
} from './ui'
import {
  automationActiveRunsNotice,
  automationFormalRunBlockReason,
  isAutomationRunActive,
} from './automationUi'
import './automation-precheck.css'

const SCHEDULE_OPTIONS: Array<{ value: P1AutomationSchedule; label: string }> = [
  { value: 'weekdays', label: '工作日' },
  { value: 'daily', label: '每天' },
  { value: 'weekly', label: '每周' },
  { value: 'hourly', label: '每小时' },
  { value: 'custom', label: '自定义 RRULE' },
  { value: 'manual', label: '仅手动' },
]

const WEEKDAY_OPTIONS = ['周日', '周一', '周二', '周三', '周四', '周五', '周六']
const AT_PATTERN = /^([01]\d|2[0-3]):[0-5]\d$/

interface StudioAutomationRuntime {
  scheduleEnabled: boolean
  scheduleIntervalMs: number | null
  activation: 'env-opt-in' | 'server-option' | 'setting' | 'disabled'
  settingEnabled: boolean
  settingControllable: boolean
  envVar: string
  configuredValue: string | null
  invalidValue: boolean
  manualAdvanceEnabled: boolean
  advanceIntervalMs: number
  schedulerRunning: boolean
  advanceTimerRunning: boolean
  note: string
}

/** Extended precheck result fields returned by the backend (p1Api keeps the legacy subset). */
interface AutomationPrecheckResultView {
  exitCode?: number | null
  timedOut?: boolean
  durationMs?: number
  command?: string
  cwd?: string | null
  stdout?: string
  stderr?: string
  outputTruncated?: boolean
  signal?: string | null
  error?: string | null
}

/** Extended retry fields returned by the backend (p1Api keeps the legacy subset). */
type AutomationItemView = P1AutomationItem & {
  retryMax?: number
  retryBackoffSec?: number
}

type AutomationRunView = P1AutomationRun & {
  preview?: boolean
  retryAttempt?: number
  retryOfRunId?: string | null
}

function retryMaxOf(item: P1AutomationItem | null | undefined): number {
  if (!item) return 0
  const raw = Number((item as AutomationItemView).retryMax ?? 0)
  return Number.isFinite(raw) ? Math.min(5, Math.max(0, Math.trunc(raw))) : 0
}

function retryBackoffOf(item: P1AutomationItem | null | undefined): number {
  if (!item) return 60
  const raw = Number((item as AutomationItemView).retryBackoffSec ?? 60)
  return Number.isFinite(raw) ? Math.min(3600, Math.max(1, Math.trunc(raw))) : 60
}

function precheckPassed(result: AutomationPrecheckResultView): boolean {
  return result.exitCode === 0 && !result.timedOut && !result.error
}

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
  rrule?: string | null,
): string {
  if (schedule === 'manual') return '仅手动'
  if (schedule === 'custom') {
    const rule = (rrule ?? '').trim()
    return rule ? `RRULE ${rule.length > 84 ? `${rule.slice(0, 81)}...` : rule}` : '自定义 RRULE'
  }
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
  if (state === 'previewed') return '预演记录（未执行）'
  if (state === 'retry_scheduled') return '等待自动重试'
  if (state === 'dispatching') return '提交中'
  if (state === 'queued') return '已排队'
  if (state === 'completed') return '已完成'
  if (state === 'precheck_failed') return '预检失败（未执行）'
  if (state === 'skipped_precheck') return '跳过（预检未执行）'
  if (state === 'failed') return '失败'
  if (state === 'running') return '运行中'
  if (state === 'canceled') return '已取消'
  if (state === 'unknown') return '待核对'
  return state
}

function automationRunDataState(state: string): string {
  if (state === 'completed') return '成功'
  if (state === 'previewed') return '预演'
  if (state === 'retry_scheduled') return '已计划重试'
  if (state === 'dispatching') return '提交中'
  if (state === 'precheck_failed') return '预检失败'
  if (state === 'skipped_precheck') return '已跳过'
  if (state === 'queued' || state === 'running') return '运行中'
  if (state === 'failed') return '失败'
  if (state === 'canceled') return '已取消'
  if (state === 'unknown') return '待核对'
  return state
}

function automationTriggerLabel(trigger?: string | null): string {
  if (trigger === 'scheduled') return '运行时定时触发'
  if (trigger === 'manual') return '手动触发'
  if (trigger === 'retry') return '自动重试'
  return trigger || 'manual'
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
  const [filter, setFilter] = useState<'all' | 'active' | 'paused' | 'manual' | 'never'>('all')
  const [legacySpaces, setLegacySpaces] = useState<P1LegacySpace[]>([])
  const [selectedId, setSelectedId] = useState<string | null>(null)

  const [runs, setRuns] = useState<P1AutomationRun[]>([])
  const [runsLoading, setRunsLoading] = useState(false)
  const [runsError, setRunsError] = useState('')
  const [runsTick, setRunsTick] = useState(0)

  const [showForm, setShowForm] = useState(false)
  const [editingId, setEditingId] = useState<string | null>(null)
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
  const [fRrule, setFRrule] = useState('')
  const [fTimeZone, setFTimeZone] = useState(browserTimeZone)
  const [fPrecheck, setFPrecheck] = useState('')
  const [fTimeout, setFTimeout] = useState('60')
  const [fRetryMax, setFRetryMax] = useState('0')
  const [fRetryBackoff, setFRetryBackoff] = useState('60')
  const [fReuse, setFReuse] = useState(true)
  const [fEnabled, setFEnabled] = useState(true)
  const [fSessionPermission, setFSessionPermission] = useState<P1SessionPermissionMode | ''>('')
  const createKeys = useIdempotencyKey('p1-automation')

  const [runBusy, setRunBusy] = useState('')
  const [runError, setRunError] = useState('')
  const runKeys = useIdempotencyKey('p1-automation-run')

  const [itemBusy, setItemBusy] = useState('')
  const [itemError, setItemError] = useState('')
  const [removeConfirm, setRemoveConfirm] = useState(false)
  const [runtime, setRuntime] = useState<StudioAutomationRuntime | null>(null)
  const [runtimeError, setRuntimeError] = useState('')
  const [runtimeBusy, setRuntimeBusy] = useState(false)
  const automationEventSeq = useStudio((s) => s.automationEventSeq)
  const automationEventSeqRef = useRef(automationEventSeq)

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
    if (automationEventSeq === automationEventSeqRef.current) return
    automationEventSeqRef.current = automationEventSeq
    void load(true)
    setRunsTick((tick) => tick + 1)
  }, [automationEventSeq, load])

  useEffect(() => {
    void load()
    let cancelled = false
    request<{ runtime: StudioAutomationRuntime }>('/studio/automations/runtime')
      .then((result) => {
        if (!cancelled) {
          setRuntime(result.runtime)
          setRuntimeError('')
        }
      })
      .catch((caught) => {
        if (!cancelled) {
          setRuntime(null)
          setRuntimeError(errorText(caught))
        }
      })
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
      if (filter === 'never' && item.lastRunAt) return false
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
        item.rrule ?? '',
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

  const scheduleAutoEnabled = runtime?.scheduleEnabled === true
  const nextRunText = (iso?: string | null): string =>
    !iso
      ? '—'
      : `${scheduleAutoEnabled ? '下次运行' : '计划时刻（未开启自动触发）'} ${formatDateTime(iso)}`

  const activeRuns = runs.filter((run) => isAutomationRunActive(run.state))
  const activeRunsNotice = automationActiveRunsNotice(activeRuns.length)
  const formalRunBlock = selected
    ? automationFormalRunBlockReason({
        automationsEnabled,
        itemEnabled: selected.enabled,
      })
    : null
  const hasActiveRuns = activeRuns.length > 0
  const pendingRetryRuns = runs.filter((run) => run.state === 'retry_scheduled')
  const hasPendingRetries = pendingRetryRuns.length > 0
  const latestRetryRun = pendingRetryRuns[0] ?? null
  const latestFormalRun =
    runs.find(
      (run) =>
        run.state !== 'previewed' && !(run as AutomationRunView).preview,
    ) ?? null
  const pendingRetryParent =
    latestRetryRun && (latestRetryRun as AutomationRunView).retryOfRunId
      ? runs.find(
          (run) => run.runId === (latestRetryRun as AutomationRunView).retryOfRunId,
        ) ?? null
      : null
  const latestFailedRun =
    pendingRetryParent &&
    (pendingRetryParent.state === 'failed' || pendingRetryParent.state === 'precheck_failed')
      ? pendingRetryParent
      : latestFormalRun &&
          (latestFormalRun.state === 'failed' || latestFormalRun.state === 'precheck_failed')
        ? latestFormalRun
        : null
  const selectedRetryMax = retryMaxOf(selected)
  const selectedRetryBackoff = retryBackoffOf(selected)
  useEffect(() => {
    if (hasActiveRuns) {
      const timer = window.setInterval(() => {
        setRunsTick((tick) => tick + 1)
      }, 2500)
      return () => window.clearInterval(timer)
    }
    if (hasPendingRetries) {
      const timer = window.setInterval(() => {
        setRunsTick((tick) => tick + 1)
      }, 8000)
      return () => window.clearInterval(timer)
    }
    return
  }, [hasActiveRuns, hasPendingRetries])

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

  const closeForm = () => {
    if (createBusy) return
    setShowForm(false)
    setEditingId(null)
    setFormError('')
  }

  const openCreate = () => {
    setShowForm(true)
    setEditingId(null)
    setFormError('')
    setFName('')
    setFInstruction('')
    setFOwnerKey(defaultOwnerKey)
    setFSpaceId('')
    setFProjectIds([])
    setFSchedule('weekdays')
    setFAt('09:30')
    setFWeekday('1')
    setFRrule('')
    setFTimeZone(browserTimeZone())
    setFPrecheck('')
    setFTimeout('60')
    setFRetryMax('0')
    setFRetryBackoff('60')
    setFReuse(true)
    setFEnabled(true)
    setFSessionPermission('')
    setItemError('')
  }

  const openEdit = (item: P1AutomationItem) => {
    setShowForm(true)
    setEditingId(item.id)
    setFormError('')
    setFName(item.name)
    setFInstruction(item.instruction)
    setFOwnerKey(targetKeyOf(item.owner))
    setFSpaceId(item.spaceId ?? '')
    setFProjectIds([...item.projectIds])
    setFSchedule(item.schedule)
    setFAt(item.at)
    setFWeekday(String(item.weekday ?? 1))
    setFRrule(item.rrule ?? '')
    setFTimeZone(item.timeZone || browserTimeZone())
    setFPrecheck(item.precheck?.command ?? '')
    setFTimeout(String(item.timeout || 60))
    setFRetryMax(String(retryMaxOf(item)))
    setFRetryBackoff(String(retryBackoffOf(item)))
    setFReuse(item.reuse)
    setFEnabled(item.enabled)
    setFSessionPermission(item.sessionPermission ?? '')
    setSelectedId(item.id)
    setRemoveConfirm(false)
    setItemError('')
  }

  async function toggleAutomation(item: P1AutomationItem, next: boolean) {
    if (itemBusy) return
    setItemBusy(`toggle:${item.id}`)
    setItemError('')
    try {
      const result = await pageWrite<{ item: P1AutomationItem }>(
        'PATCH',
        `/studio/automations/${encodeURIComponent(item.id)}`,
        { expectedVersion: item.version, enabled: next },
      )
      setItems((current) => current.map((entry) => (entry.id === item.id ? result.item : entry)))
      if (selectedId === item.id) setRunsTick((tick) => tick + 1)
      actions.showToast(next ? '已启用定时任务' : '已停用定时任务', item.name, 'ok')
    } catch (caught) {
      const message = errorText(caught)
      setItemError(message)
      actions.showToast(next ? '启用失败' : '停用失败', message, 'error')
      if ((caught as { status?: number }).status === 409) void load(true)
    } finally {
      setItemBusy('')
    }
  }

  async function removeAutomation(item: P1AutomationItem) {
    if (itemBusy) return
    setItemBusy(`delete:${item.id}`)
    setItemError('')
    try {
      await pageWrite<{ removed: boolean; id: string }>(
        'DELETE',
        `/studio/automations/${encodeURIComponent(item.id)}`,
        { expectedVersion: item.version },
      )
      const remaining = items.filter((entry) => entry.id !== item.id)
      setItems(remaining)
      if (selectedId === item.id) setSelectedId(remaining[0]?.id ?? null)
      setRemoveConfirm(false)
      if (editingId === item.id) {
        setShowForm(false)
        setEditingId(null)
      }
      actions.showToast('定时任务已删除', item.name, 'ok')
    } catch (caught) {
      const message = errorText(caught)
      setItemError(message)
      actions.showToast('删除失败', message, 'error')
      if ((caught as { status?: number }).status === 409) {
        void load(true)
        setRunsTick((tick) => tick + 1)
      }
    } finally {
      setItemBusy('')
    }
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
    const rruleValue = fRrule.trim()
    if (fSchedule === 'custom') {
      if (!rruleValue) {
        setFormError('自定义 RRULE 调度必须填写 rrule，例如 FREQ=WEEKLY;BYDAY=MO,WE,FR;BYHOUR=9;BYMINUTE=0。')
        return
      }
    } else if (!AT_PATTERN.test(atValue)) {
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
    const retryMaxValue = Number.parseInt(fRetryMax, 10)
    if (!Number.isFinite(retryMaxValue) || retryMaxValue < 0 || retryMaxValue > 5) {
      setFormError('失败自动重试次数必须在 0–5 次之间。')
      return
    }
    const retryBackoffValue = Number.parseInt(fRetryBackoff, 10)
    if (!Number.isFinite(retryBackoffValue) || retryBackoffValue < 1 || retryBackoffValue > 3600) {
      setFormError('重试间隔必须在 1–3600 秒之间。')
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
    const fieldsPayload: P1CreateAutomationBody & {
      retryMax: number
      retryBackoffSec: number
    } = {
      name: nameValue,
      owner: { kind: ownerTarget.kind, id: ownerTarget.id, version: ownerTarget.version },
      instruction: instructionValue,
      schedule: fSchedule,
      ...(fSchedule === 'custom' ? { rrule: rruleValue } : { at: atValue }),
      ...(fSchedule === 'weekly' ? { weekday: weekdayValue } : {}),
      timeZone: zoneValue,
      enabled: fEnabled,
      reuse: fReuse,
      timeout: timeoutValue,
      retryMax: retryMaxValue,
      retryBackoffSec: retryBackoffValue,
      sessionPermission: fSessionPermission === '' ? null : fSessionPermission,
      spaceId: formSpace ? formSpace.id : null,
      projectIds: fProjectIds,
      precheck: precheckValue ? { command: precheckValue } : null,
    }
    const editingItem = editingId ? items.find((item) => item.id === editingId) : null
    const payload: P1CreateAutomationBody = {
      ...fieldsPayload,
      ...(precheckValue ? { precheck: { command: precheckValue } } : {}),
    }
    if (!formSpace) delete payload.spaceId
    setCreateBusy(true)
    setFormError('')
    try {
      if (editingItem) {
        const result = await pageWrite<{ item: P1AutomationItem }>(
          'PATCH',
          `/studio/automations/${encodeURIComponent(editingItem.id)}`,
          { expectedVersion: editingItem.version, ...fieldsPayload },
        )
        const item = result.item
        setItems((current) => current.map((entry) => (entry.id === item.id ? item : entry)))
        actions.showToast(
          '定时任务已更新',
          `${item.name} · ${nextRunText(item.nextRunAt)}`,
          'ok',
        )
        setShowForm(false)
        setEditingId(null)
        setSelectedId(item.id)
        setRunsTick((tick) => tick + 1)
        return
      }
      const result = await createStudioAutomation(
        payload,
        createKeys.keyFor(JSON.stringify(payload)),
      )
      createKeys.reset()
      const item = result.item
      actions.showToast(
        '定时任务已创建',
        `${item.name} · ${nextRunText(item.nextRunAt)}`,
        'ok',
      )
      setShowForm(false)
      setEditingId(null)
      setFilter('all')
      setQuery('')
      setSelectedId(item.id)
      await load(true)
      setRunsTick((tick) => tick + 1)
    } catch (caught) {
      const message = errorText(caught)
      setFormError(message)
      actions.showToast(editingItem ? '更新失败' : '创建失败', message, 'error')
      if ((caught as { status?: number }).status === 409) void load(true)
    } finally {
      setCreateBusy(false)
    }
  }

  async function toggleScheduler(next: boolean) {
    if (runtimeBusy || !runtime) return
    setRuntimeBusy(true)
    setRuntimeError('')
    try {
      const result = await pageWrite<{ runtime: StudioAutomationRuntime }>(
        'PATCH',
        '/studio/automations/runtime',
        { scheduleEnabled: next },
      )
      setRuntime(result.runtime)
      actions.showToast(
        next ? '定时自动调度已开启' : '定时自动调度已关闭',
        next
          ? `运行期间每 ${result.runtime.scheduleIntervalMs ?? 5000} ms 检查一次到期任务；停止应用后停止。`
          : '定时规则不会自动触发，手动提交的运行仍由应用内推进循环同步。',
        next ? 'ok' : 'info',
      )
    } catch (caught) {
      const message = errorText(caught)
      setRuntimeError(message)
      actions.showToast('切换定时自动调度失败', message, 'error')
    } finally {
      setRuntimeBusy(false)
    }
  }

  async function runAutomation(item: P1AutomationItem, dryRun: boolean) {
    if (runBusy) return
    if (!dryRun) {
      const blocked = automationFormalRunBlockReason({
        automationsEnabled,
        itemEnabled: item.enabled,
      })
      if (blocked) {
        setRunError(blocked)
        actions.showToast('正式运行失败', blocked, 'error')
        return
      }
    }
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
      const label = automationRunLabel(result.state)
      const resultView = result as AutomationRunView
      const failedFormal =
        !dryRun && (result.state === 'failed' || result.state === 'precheck_failed')
      const retryHint =
        failedFormal && retryMaxOf(item) > 0
          ? ` · 自动重试策略：最多 ${retryMaxOf(item)} 次，间隔 ${retryBackoffOf(item)} 秒（详见运行记录）`
          : ''
      const retryAttemptHint =
        (resultView.retryAttempt ?? 0) > 0
          ? ` · 自动重试 #${resultView.retryAttempt}`
          : ''
      const toastTitle = dryRun
        ? '已生成试运行预演记录（未执行）'
        : result.state === 'precheck_failed'
          ? '预检失败，正式运行未启动'
          : result.state === 'skipped_precheck'
            ? '正式运行已跳过（预检未执行）'
            : result.state === 'failed'
              ? '正式运行未执行（提交失败）'
              : result.state === 'queued' || result.state === 'dispatching' || result.state === 'running'
                ? '已提交受控任务调度器'
                : result.state === 'completed'
                  ? '正式运行已完成'
                  : '正式运行已更新'
      actions.showToast(
        toastTitle,
        `${result.runId} · ${label}${retryAttemptHint}${retryHint}${
          result.error ? ` · ${result.error}` : ''
        }`,
        result.state === 'failed' ||
          result.state === 'precheck_failed' ||
          result.state === 'skipped_precheck' ||
          result.error
          ? 'warn'
          : 'ok',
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
    <PageDialog className="preferences work-area" title="自动化">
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
                onClick={() => {
                  setShowForm(false)
                  setEditingId(null)
                  setFormError('')
                  setRemoveConfirm(false)
                }}
              >
                <Clock size={18} />
                <span>自动化</span>
              </button>
            </div>
            <div className="work-feed">
              <h3>定时任务</h3>
              {items.map((item) => (
                <button
                  type="button"
                  key={item.id}
                  title={item.name}
                  aria-current={selected?.id === item.id ? 'true' : undefined}
                  onClick={() => {
                    setSelectedId(item.id)
                    setShowForm(false)
                    setEditingId(null)
                    setFormError('')
                    setRemoveConfirm(false)
                  }}
                >
                  <Clock size={15} />
                  <span className="flex stack">
                    <b className="ellipsis">{item.name}</b>
                    <small className="ellipsis">
                      {item.enabled ? scheduleText(item.schedule, item.at, item.weekday, item.rrule) : '已停用'} ·{' '}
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
            <div id="prefContent" data-page="automations">
              <div className="dt-pref page-reveal" data-dt-pref="automations">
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
                      setFilter(event.target.value as 'all' | 'active' | 'paused' | 'manual' | 'never')
                    }
                    aria-label="筛选任务"
                  >
                    <option value="all">全部任务</option>
                    <option value="active">已启用</option>
                    <option value="paused">已停用</option>
                    <option value="manual">仅手动</option>
                    <option value="never">未运行</option>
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
                  试运行只产生预演记录（不执行）；正式运行仅使用受控调度器（Agent/Engine 只读调查；fixture 演示模型不记为成功），不会自动放权
                </small>

                {runtime ? (
                  <div
                    className={`page-notice ${runtime.scheduleEnabled ? '' : 'page-notice--warn'} between`}
                    role="status"
                  >
                    <span>
                      {runtime.scheduleEnabled
                        ? `定时自动触发已开启：${runtime.activation === 'env-opt-in' ? `环境变量 ${runtime.envVar}=${runtime.configuredValue}` : runtime.activation === 'setting' ? '自动化页面开关' : '服务端显式配置'} · 每 ${runtime.scheduleIntervalMs} ms 检查一次 · 仅在应用运行时触发，停止服务即停止；手动提交的运行由应用内推进循环同步（每 ${runtime.advanceIntervalMs} ms）。`
                        : runtime.invalidValue
                          ? `定时自动触发未开启：环境变量 ${runtime.envVar}=${runtime.configuredValue} 无效。请改为正整数毫秒（例如 5000）并重启后端；未开启时定时规则不会自动执行，仅手动提交的运行会由应用内推进循环同步。`
                          : `定时自动触发未开启：定时规则只保存定义，不会自动执行。${runtime.settingControllable ? '可在右侧开启定时自动调度，' : `请设置环境变量 ${runtime.envVar} 为正整数毫秒（例如 5000）并重启后端，`}仅在应用运行时按周期触发，关闭服务即停止；手动提交的运行仍由应用内推进循环同步。`}
                    </span>
                    {runtime.settingControllable ? (
                      <label className="cat-check ow-scheduler-toggle">
                        <input
                          type="checkbox"
                          checked={runtime.settingEnabled && runtime.scheduleEnabled}
                          disabled={runtimeBusy}
                          onChange={(event) => void toggleScheduler(event.target.checked)}
                        />
                        定时自动调度
                      </label>
                    ) : null}
                  </div>
                ) : runtimeError ? (
                  <p className="page-notice page-notice--warn" role="status">
                    读取运行时调度状态失败（{runtimeError}），默认按未开启处理：定时规则不会自动触发。设置环境变量 RELAY_STUDIO_RUNTIME_TICK_MS 后重启后端可显式开启（仅应用运行时触发）。
                  </p>
                ) : null}

                {!automationsEnabled ? (
                  <p className="page-notice page-notice--warn" role="status">
                    当前后端未开启自动化能力（capabilities.automations=false）。
                  </p>
                ) : null}

                {showForm ? (
                  <form
                    className="cat-form page-form-card page-auto-form page-reveal"
                    onSubmit={submitCreate}
                    autoComplete="off"
                  >
                    <div className="between">
                      <h3>{editingId ? '编辑定时任务' : '新建定时任务'}</h3>
                      <button
                        type="button"
                        className="icon"
                        aria-label="收起表单"
                        title="收起表单"
                        onClick={closeForm}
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
                      {fSchedule === 'custom' ? null : (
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
                      )}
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
                    {fSchedule === 'custom' ? (
                      <label className="cat-field">
                        <span>自定义 RRULE（RFC 5545）</span>
                        <input
                          value={fRrule}
                          onChange={(event) => setFRrule(event.target.value)}
                          placeholder="FREQ=WEEKLY;BYDAY=MO,WE,FR;BYHOUR=9;BYMINUTE=0"
                          maxLength={2048}
                          required
                          disabled={createBusy}
                        />
                        <small>
                          支持 FREQ=YEARLY/MONTHLY/WEEKLY/DAILY/HOURLY、INTERVAL、BYDAY（含多日）、BYMONTHDAY、BYMONTH、BYHOUR、BYMINUTE、BYSETPOS、WKST、COUNT、UNTIL；时区使用上方 IANA 时区，显示时间由规则推导。
                        </small>
                      </label>
                    ) : null}
                    <small className="page-inline-note">
                      当前周期：{scheduleText(fSchedule, fAt, Number.parseInt(fWeekday, 10), fRrule)} · 时区{' '}
                      {fTimeZone || '—'} ·{' '}
                      {runtime?.scheduleEnabled
                        ? `保存后由运行时定时调度在应用运行期间触发（每 ${runtime.scheduleIntervalMs} ms 检查）`
                        : runtime?.settingControllable
                          ? '保存后仅保存定义；可在自动化页开启定时自动调度或手动运行'
                          : '保存后仅保存定义；当前未开启运行时自动触发，需手动运行'}
                      ，试运行不等待计划时间。
                    </small>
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
                    <label className="cat-field">
                      <span>定时任务会话权限</span>
                      <select
                        value={fSessionPermission}
                        onChange={(event) =>
                          setFSessionPermission(event.target.value as P1SessionPermissionMode | '')
                        }
                        disabled={createBusy}
                        aria-label="定时任务会话权限"
                      >
                        <option value="">使用全局默认（新会话创建时生效）</option>
                        {SESSION_PERMISSION_MODES.map((item) => (
                          <option key={item.mode} value={item.mode}>
                            {item.label} · {item.description}
                            {item.warning ? '（高风险）' : ''}
                          </option>
                        ))}
                      </select>
                      <small>
                        仅作用于该定时任务创建或复用的会话；选择 full_access
                        时，Bot 在定时/正式运行时可不经逐次批准自动执行工具，请谨慎使用。
                      </small>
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
                    <div className="cat-pair">
                      <label className="cat-field">
                        <span>失败自动重试次数（0–5）</span>
                        <input
                          type="number"
                          min={0}
                          max={5}
                          step={1}
                          value={fRetryMax}
                          onChange={(event) => setFRetryMax(event.target.value)}
                          required
                          disabled={createBusy}
                        />
                      </label>
                      <label className="cat-field">
                        <span>重试间隔（秒，1–3600）</span>
                        <input
                          type="number"
                          min={1}
                          max={3600}
                          step={1}
                          value={fRetryBackoff}
                          onChange={(event) => setFRetryBackoff(event.target.value)}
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
                      预检命令会在首个关联项目的根目录中通过系统 shell 真实执行（使用脱敏环境变量，超时后终止进程树）；退出码非 0、超时或无法启动时，本次正式运行记为「预检失败」且不会创建会话或回合。未配置项目或项目路径不可用时预检会明确失败。手动试运行只产生预演记录，不等待计划时间，也不执行预检或指令。失败自动重试只针对正式运行的失败或预检失败记录：按设置间隔生成待执行重试，由定时调度器在计划时刻触发（最多 retryMax 次）；任务停用、取消或达到上限后不会继续重试，且不会把失败记为成功。
                    </small>
                    <div className="cat-footer">
                      <button
                        type="button"
                        className="btn"
                        onClick={closeForm}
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
                        {createBusy
                          ? editingId
                            ? '保存中…'
                            : '创建中…'
                          : editingId
                            ? '保存更改'
                            : '创建任务'}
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
                    ) : items.length > 0 ? (
                      <button
                        type="button"
                        className="btn"
                        onClick={() => {
                          setQuery('')
                          setFilter('all')
                        }}
                      >
                        清除筛选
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
                              setEditingId(null)
                              setFormError('')
                              setRemoveConfirm(false)
                              setItemError('')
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
                                {item.sessionPermission
                                  ? ` · ${sessionPermissionMeta(item.sessionPermission).label}`
                                  : ''}
                              </small>
                            </span>
                            <span className="dt-stack dt-trigger">
                              <span>{scheduleText(item.schedule, item.at, item.weekday, item.rrule)}</span>
                              <small>
                                {item.schedule === 'manual'
                                  ? '仅手动触发'
                                  : nextRunText(item.nextRunAt)}
                              </small>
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
                              title="手动试运行：仅生成预演记录，跳过预检且不执行"
                            >
                              {runBusy === `${item.id}:dry` ? (
                                <Loader2 className="page-spin" size={13} />
                              ) : (
                                <Play size={13} />
                              )}
                              {runBusy === `${item.id}:dry` ? '试运行中…' : '试运行'}
                            </button>
                            <button
                              type="button"
                              className="btn"
                              onClick={() => openEdit(item)}
                              disabled={!!itemBusy || !automationsEnabled}
                              title="编辑任务"
                            >
                              <Pencil size={13} />
                              编辑
                            </button>
                            <PrefSwitch
                              checked={item.enabled}
                              onChange={(next) => void toggleAutomation(item, next)}
                              label={item.enabled ? `停用 ${item.name}` : `启用 ${item.name}`}
                              disabled={!!itemBusy || !automationsEnabled}
                            />
                          </div>
                        </div>
                      )
                    })}
                  </div>
                ) : null}

                {selected ? (
                  <section
                    className="ow-rule-detail page-auto-detail page-reveal"
                    key={selected.id}
                  >
                    <div className="dt-heading dt-wrap">
                      <Clock size={16} />
                      <b className="dt-grow">{selected.name}</b>
                      <Pill tone={selected.enabled ? 'ok' : 'muted'}>
                        {selected.enabled ? '已启用' : '已停用'}
                      </Pill>
                      <Pill tone={selected.schedule === 'manual' ? 'muted' : 'info'}>
                        {scheduleText(selected.schedule, selected.at, selected.weekday, selected.rrule)}
                      </Pill>
                      <button
                        type="button"
                        className="btn"
                        onClick={() => openEdit(selected)}
                        disabled={!!itemBusy || !automationsEnabled}
                      >
                        <Pencil size={14} />
                        编辑任务
                      </button>
                      <button
                        type="button"
                        className="btn page-danger"
                        onClick={() => setRemoveConfirm(true)}
                        disabled={!!itemBusy || !automationsEnabled}
                      >
                        <Trash2 size={14} />
                        删除
                      </button>
                    </div>
                    {itemError ? <ErrorLine message={itemError} /> : null}
                    {removeConfirm ? (
                      <div className="dt-wrap ow-remove">
                        <span className="dt-grow">
                          删除「{selected.name}」及其运行记录？该操作不可撤销。
                        </span>
                        <button
                          type="button"
                          className="btn"
                          onClick={() => setRemoveConfirm(false)}
                          disabled={!!itemBusy}
                        >
                          取消
                        </button>
                        <button
                          type="button"
                          className="btn page-danger"
                          onClick={() => void removeAutomation(selected)}
                          disabled={!!itemBusy}
                        >
                          {itemBusy === `delete:${selected.id}` ? (
                            <Loader2 className="page-spin" size={14} />
                          ) : (
                            <Trash2 size={14} />
                          )}
                          {itemBusy === `delete:${selected.id}` ? '删除中…' : '确认删除'}
                        </button>
                      </div>
                    ) : null}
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
                        <span>周期：{scheduleText(selected.schedule, selected.at, selected.weekday, selected.rrule)}</span>
                        <span>时区：{selected.timeZone}</span>
                        <span>
                          {scheduleAutoEnabled
                            ? `下次运行：${formatDateTime(selected.nextRunAt)}`
                            : `计划时刻（当前未开启运行时自动触发）：${formatDateTime(selected.nextRunAt)}`}
                        </span>
                        <span>上次运行：{formatDateTime(selected.lastRunAt)}</span>
                        <span>
                          失败自动重试：{selectedRetryMax} 次 · 间隔 {selectedRetryBackoff} 秒
                        </span>
                      </div>
                      {formalRunBlock ? (
                        <p className="page-notice page-notice--warn" role="status">
                          {formalRunBlock}
                        </p>
                      ) : null}
                      {activeRunsNotice ? (
                        <p className="page-notice page-notice--warn" role="status">
                          {activeRunsNotice}
                        </p>
                      ) : null}
                      {hasPendingRetries ? (
                        <p className="page-notice page-notice--warn" role="status">
                          有 {pendingRetryRuns.length} 条运行等待自动重试：由定时调度器在计划时刻触发（当前定时自动调度
                          {scheduleAutoEnabled ? '已开启' : '未开启'}）；停用任务会取消待执行重试，完成或取消前无法删除任务。
                        </p>
                      ) : null}
                      {latestFailedRun || latestRetryRun ? (
                        <div
                          className="page-notice page-notice--error auto-failure-banner"
                          role="alert"
                        >
                          {latestFailedRun ? (
                            <>
                              <b>
                                最近一次正式运行未成功：{automationRunLabel(latestFailedRun.state)} · #
                                {latestFailedRun.runId}
                              </b>
                              {latestFailedRun.error ? (
                                <span>{latestFailedRun.error}</span>
                              ) : null}
                            </>
                          ) : null}
                          {latestRetryRun ? (
                            <span>
                              已计划自动重试 #{latestRetryRun.runId}（第{' '}
                              {(latestRetryRun as AutomationRunView).retryAttempt ?? 1} 次）· 计划时刻{' '}
                              {latestRetryRun.scheduledAt
                                ? formatDateTime(latestRetryRun.scheduledAt)
                                : '—'}{' '}
                              · 等待定时调度器触发；停用任务会取消该重试。
                            </span>
                          ) : latestFailedRun ? (
                            <span>
                              {!selected.enabled
                                ? '任务已停用，不会自动重试。'
                                : selectedRetryMax <= 0
                                  ? '未配置自动重试（retryMax=0）。'
                                  : ((latestFailedRun as AutomationRunView).retryAttempt ?? 0) >=
                                      selectedRetryMax
                                    ? `已达到自动重试上限（${selectedRetryMax} 次），未再安排重试。`
                                    : '当前没有待执行的自动重试记录（可能已取消或已被调度器处理）。'}
                            </span>
                          ) : null}
                        </div>
                      ) : null}
                      <div className="dt-wrap ow-simulate">
                        <div className="dt-stack dt-grow">
                          <small>
                            {selected.precheck?.command
                              ? `预检 · ${selected.precheck.command} · ${selected.precheck.timeout ?? selected.timeout} 秒超时 · 在首个项目根目录执行，失败会阻止正式运行`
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
                          title="试运行：仅生成预演记录，跳过预检且不执行指令"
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
                          disabled={!!runBusy || formalRunBlock !== null}
                          title={
                            formalRunBlock ??
                            '正式运行：提交受控任务调度器（只读调查或普通回复），不会自动放权'
                          }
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
                        暂无运行记录。试运行只产生预演记录，不执行指令；正式运行由受控任务调度器真实执行并记录对应会话（不自动放权）。
                      </small>
                    ) : null}

                    {runs.length > 0 ? (
                      <div className="dt-table ow-records">
                        {runs.map((run, index) => {
                          const precheck = run.precheckResult as
                            | AutomationPrecheckResultView
                            | null
                            | undefined
                          return (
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
                              {(run as AutomationRunView).retryAttempt &&
                              ((run as AutomationRunView).retryAttempt ?? 0) > 0 ? (
                                <span className="auto-retry-badge">
                                  自动重试 #{(run as AutomationRunView).retryAttempt}
                                </span>
                              ) : null}
                              <span className="dt-grow ellipsis">
                                #{run.runId} ·{' '}
                                {automationTriggerLabel(run.trigger)}{' '}
                                · {formatDateTime(run.startedAt ?? run.createdAt)}
                              </span>
                              <time>{formatDateTime(run.createdAt)}</time>
                            </summary>
                            <div className="ow-record-body">
                              <div className="page-auto-dates">
                                <span>定义 v{run.definitionVersion ?? '—'}</span>
                                {((run as AutomationRunView).retryAttempt ?? 0) > 0 ? (
                                  <span>
                                    自动重试第 {(run as AutomationRunView).retryAttempt} 次
                                  </span>
                                ) : null}
                                {(run as AutomationRunView).retryOfRunId ? (
                                  <span>
                                    重试自 #{(run as AutomationRunView).retryOfRunId}
                                  </span>
                                ) : null}
                                {run.reused ? <span>复用上次会话</span> : null}
                                {run.conversationId ? (
                                  <span>会话 {run.conversationId}</span>
                                ) : null}
                                {run.scheduledAt ? (
                                  <span>计划时刻 {formatDateTime(run.scheduledAt)}</span>
                                ) : null}
                              </div>
                              {run.state === 'retry_scheduled' ? (
                                <small className="muted">
                                  等待自动重试：定时调度器会在计划时刻触发本次重试（当前定时自动调度
                                  {scheduleAutoEnabled ? '已开启' : '未开启'}）；停用任务会取消该重试。
                                </small>
                              ) : null}
                              {precheck ? (
                                <div className="auto-precheck">
                                  <div className="auto-precheck-head">
                                    <span
                                      className={`auto-precheck-status ${
                                        precheckPassed(precheck) ? 'is-ok' : 'is-fail'
                                      }`}
                                    >
                                      {precheckPassed(precheck) ? '预检通过' : '预检失败'}
                                    </span>
                                    <span className="auto-precheck-meta">
                                      {`exit ${precheck.exitCode ?? '—'}`}
                                      {precheck.timedOut ? ' · 超时' : ''}
                                      {typeof precheck.durationMs === 'number'
                                        ? ` · ${precheck.durationMs} ms`
                                        : ''}
                                      {precheck.signal ? ` · 信号 ${precheck.signal}` : ''}
                                      {precheck.outputTruncated ? ' · 输出已截断' : ''}
                                    </span>
                                  </div>
                                  {precheck.command ? (
                                    <div className="auto-precheck-cmd">
                                      <span>命令</span>
                                      <code>{precheck.command}</code>
                                    </div>
                                  ) : null}
                                  {precheck.cwd ? (
                                    <div className="auto-precheck-cmd">
                                      <span>目录</span>
                                      <code>{precheck.cwd}</code>
                                    </div>
                                  ) : null}
                                  {precheck.error ? (
                                    <div className="auto-precheck-error">{precheck.error}</div>
                                  ) : null}
                                  {precheck.stdout || precheck.stderr ? (
                                    <details className="auto-precheck-output">
                                      <summary>查看预检输出</summary>
                                      {precheck.stdout ? (
                                        <div className="auto-precheck-stream">
                                          <span>stdout</span>
                                          <pre>{precheck.stdout}</pre>
                                        </div>
                                      ) : null}
                                      {precheck.stderr ? (
                                        <div className="auto-precheck-stream">
                                          <span>stderr</span>
                                          <pre>{precheck.stderr}</pre>
                                        </div>
                                      ) : null}
                                    </details>
                                  ) : (
                                    <small className="muted">预检命令没有产生输出。</small>
                                  )}
                                </div>
                              ) : run.state === 'skipped_precheck' ? (
                                <small className="muted">
                                  预检未执行（旧记录）：该历史运行记录于受管预检执行器接入之前，未伪造退出码，也未启动受控回合。
                                </small>
                              ) : null}
                              {(run as AutomationRunView).preview || run.state === 'previewed' ? (
                                <small className="muted">预演记录：未派发，也未执行任何指令。</small>
                              ) : null}
                              {run.error ? (
                                <p className="page-notice page-notice--error">
                                  {run.error}
                                </p>
                              ) : null}
                              {run.state === 'precheck_failed' ? (
                                <small className="muted">预检未通过：未创建会话、回合或任务输入。</small>
                              ) : run.state === 'failed' && !run.conversationId ? (
                                <small className="muted">本次正式运行未执行，也未创建会话。</small>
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
                          )
                        })}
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
