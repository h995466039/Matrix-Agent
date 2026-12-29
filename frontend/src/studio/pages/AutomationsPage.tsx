import { useCallback, useEffect, useMemo, useRef, useState, type FormEvent } from 'react'
import {
  ArrowLeft,
  CircleAlert,
  ChevronDown,
  Clock,
  Copy,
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
  ShieldCheck,
  Trash2,
  Workflow,
  X,
} from 'lucide-react'
import {
  cancelStudioAutomationRetry,
  cancelStudioAutomationRun,
  decideStudioAutomationRunApproval,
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
  type PillTone,
  formatDateTime,
  pageWrite,
  useIdempotencyKey,
} from './ui'
import {
  automationActiveRunsNotice,
  automationFormalRunBlockReason,
  isAutomationRunActive,
} from './automationUi'
import { automationScheduleSummary } from './automationSchedule'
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
  pendingRetryTasks: number
  pendingRetryRuns: number
  queuedRemoteRuns?: number
  activeRemoteRuns?: number
  recovery?: { at: string; failedDispatches: number; synced: number } | null
  residentDaemon?: {
    enabled: boolean
    running: boolean
    pid: number | null
    port: number | null
    startedAt: string | null
    stateFile: string
    logFile: string
    lastError: string | null
    isDaemonProcess: boolean
  } | null
  note: string
}

type AutomationFormField =
  | 'name'
  | 'owner'
  | 'projects'
  | 'schedule'
  | 'timezone'
  | 'instruction'
  | 'timeout'
  | 'retryMax'
  | 'retryBackoff'

interface AutomationFormError {
  kind: 'validation' | 'save'
  message: string
  field?: AutomationFormField
}

interface AutomationSearchHit {
  field: string
  value: string
  before: string
  match: string
  after: string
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
  timeZone?: string | null,
): string {
  return automationScheduleSummary(schedule, at, weekday, rrule, timeZone)
}

function makeSearchHit(field: string, value: string, term: string): AutomationSearchHit | null {
  const normalizedValue = value.trim()
  if (!normalizedValue) return null
  const index = normalizedValue.toLowerCase().indexOf(term)
  if (index < 0) return null
  const start = Math.max(0, index - 22)
  const end = Math.min(normalizedValue.length, index + term.length + 30)
  return {
    field,
    value: normalizedValue,
    before: `${start > 0 ? '…' : ''}${normalizedValue.slice(start, index)}`,
    match: normalizedValue.slice(index, index + term.length),
    after: `${normalizedValue.slice(index + term.length, end)}${end < normalizedValue.length ? '…' : ''}`,
  }
}

function automationRunLabel(state: string): string {
  if (state === 'awaiting_approval') return '等待人工批准'
  if (state === 'skipped_missed') return '已错过（超宽限）'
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
  if (state === 'awaiting_approval') return '待批准'
  if (state === 'skipped_missed') return '已错过'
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
  const [selectedId, setSelectedId] = useState<string | null>(() => {
    const params = new URLSearchParams(window.location.hash.split('?')[1])
    return params.get('selected')
  })

  const [runs, setRuns] = useState<P1AutomationRun[]>([])
  const [runsLoading, setRunsLoading] = useState(false)
  const [runsError, setRunsError] = useState('')
  const [runsTick, setRunsTick] = useState(0)

  const [showForm, setShowForm] = useState(false)
  const [editingId, setEditingId] = useState<string | null>(null)
  const [createBusy, setCreateBusy] = useState(false)
  const [formError, setFormError] = useState<AutomationFormError | null>(null)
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
  const [retryCancelBusy, setRetryCancelBusy] = useState('')
  const [retryActionError, setRetryActionError] = useState('')
  const [retryActionNotice, setRetryActionNotice] = useState('')
  const retryCancelKeys = useIdempotencyKey('p1-automation-cancel-retry')

  const [itemBusy, setItemBusy] = useState('')
  const [itemError, setItemError] = useState('')
  const [removeConfirm, setRemoveConfirm] = useState(false)
  const [runtime, setRuntime] = useState<StudioAutomationRuntime | null>(null)
  const [runtimeError, setRuntimeError] = useState('')
  const [runtimeBusy, setRuntimeBusy] = useState(false)
  const [residentBusy, setResidentBusy] = useState(false)
  const [cancelRunBusy, setCancelRunBusy] = useState('')
  const [approvalBusy, setApprovalBusy] = useState('')
  const [runActionError, setRunActionError] = useState('')
  const [runActionNotice, setRunActionNotice] = useState('')
  const cancelRunKeys = useIdempotencyKey('p1-automation-cancel-run')
  const approvalKeys = useIdempotencyKey('p1-automation-approval')
  const [fSshEnabled, setFSshEnabled] = useState(false)
  const [fSshHostId, setFSshHostId] = useState('')
  const [fSshProjectId, setFSshProjectId] = useState('')
  const [fSshEngine, setFSshEngine] = useState<'shell' | 'opencode' | 'pi' | 'dsh'>('shell')
  const [fSshWorktreeId, setFSshWorktreeId] = useState('')
  const [fSshRemotePath, setFSshRemotePath] = useState('')
  const [fSshApproval, setFSshApproval] = useState(true)
  const [fSshMaxConcurrent, setFSshMaxConcurrent] = useState('1')
  const [sshHosts, setSshHosts] = useState<Array<{ hostId: string; name: string; supported?: boolean }>>([])
  const [sshProjects, setSshProjects] = useState<
    Array<{ projectId: string; name: string; code?: string; hostId: string; enabled?: boolean }>
  >([])
  const [sshOptionsError, setSshOptionsError] = useState('')
  const automationEventSeq = useStudio((s) => s.automationEventSeq)
  const automationEventSeqRef = useRef(automationEventSeq)
  const formFieldRefs = useRef<Partial<Record<AutomationFormField, HTMLElement | null>>>({})
  const createButtonRef = useRef<HTMLButtonElement>(null)
  const editButtonRefs = useRef<Map<string, HTMLButtonElement>>(new Map())
  const editReturnIdRef = useRef<string | null>(null)
  const selectedListRowRef = useRef<HTMLDivElement>(null)
  const workFeedRef = useRef<HTMLDivElement>(null)
  const deleteButtonRef = useRef<HTMLButtonElement>(null)
  const cancelRemoveRef = useRef<HTMLButtonElement>(null)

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
  const searchHits = useMemo(() => {
    const term = query.trim().toLowerCase()
    const hits = new Map<string, AutomationSearchHit>()
    if (!term) return hits
    for (const item of visible) {
      const space = spaceOptions.find((option) => option.id === item.spaceId)?.name ?? item.spaceId ?? ''
      const projectNames = item.projectIds
        .map((id) => projects.find((project) => project.id === id)?.name ?? id)
        .join('、')
      const candidates: Array<[string, string]> = [
        ['名称', item.name],
        ['项目', projectNames],
        ['指令', item.instruction],
        ['执行对象', targetName(item.owner)],
        ['空间', space],
        ['周期', scheduleText(item.schedule, item.at, item.weekday, item.rrule, item.timeZone)],
      ]
      for (const [field, value] of candidates) {
        const hit = makeSearchHit(field, value, term)
        if (hit) {
          hits.set(item.id, hit)
          break
        }
      }
    }
    return hits
  }, [items, projects, query, spaceOptions, targetName, visible])

  const selectedIdResolved = selected?.id ?? null
  useEffect(() => {
    const frame = window.requestAnimationFrame(() => {
      selectedListRowRef.current?.scrollIntoView({ block: 'nearest', inline: 'nearest' })
      workFeedRef.current
        ?.querySelector<HTMLElement>('[aria-current="true"]')
        ?.scrollIntoView({ block: 'nearest', inline: 'nearest' })
    })
    return () => window.cancelAnimationFrame(frame)
  }, [selectedIdResolved, visible.length])

  useEffect(() => {
    if (!removeConfirm) return
    const frame = window.requestAnimationFrame(() => {
      cancelRemoveRef.current?.focus({ preventScroll: true })
    })
    return () => window.cancelAnimationFrame(frame)
  }, [removeConfirm, selectedIdResolved])

  useEffect(() => {
    setRetryActionError('')
    setRetryActionNotice('')
    setRunActionError('')
    setRunActionNotice('')
  }, [selectedIdResolved])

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

  useEffect(() => {
    if (!showForm || !fSshEnabled) return
    let cancelled = false
    setSshOptionsError('')
    request<{ items: Array<{ hostId?: string; id?: string; name?: string; supported?: boolean }> }>('/studio/ssh-hosts')
      .then(async (hostResult) => {
        const hosts = (hostResult.items ?? [])
          .map((item) => ({
            hostId: String(item.hostId ?? item.id ?? ''),
            name: String(item.name ?? item.hostId ?? item.id ?? ''),
            supported: item.supported !== false,
          }))
          .filter((item) => item.hostId)
        const lists = await Promise.all(
          hosts.map(async (host) => {
            try {
              const result = await request<{
                items: Array<{
                  projectId?: string
                  id?: string
                  name?: string
                  code?: string
                  hostId?: string
                  enabled?: boolean
                }>
              }>(`/studio/ssh-hosts/${encodeURIComponent(host.hostId)}/projects`)
              return (result.items ?? [])
                .map((item) => ({
                  projectId: String(item.projectId ?? item.id ?? ''),
                  name: String(item.name ?? item.projectId ?? ''),
                  code: item.code,
                  hostId: host.hostId,
                  enabled: item.enabled !== false,
                }))
                .filter((item) => item.projectId)
            } catch {
              return []
            }
          }),
        )
        if (cancelled) return
        const collectedProjects = lists.flat()
        setSshHosts(hosts)
        setSshProjects(collectedProjects)
        setFSshHostId((current) => (current || hosts[0]?.hostId || ''))
      })
      .catch((caught) => {
        if (!cancelled) setSshOptionsError(errorText(caught))
      })
    return () => {
      cancelled = true
    }
  }, [showForm, fSshEnabled])

  useEffect(() => {
    if (!fSshEnabled || !fSshProjectId) return
    const match = sshProjects.find((project) => project.projectId === fSshProjectId)
    if (match && fSshHostId !== match.hostId) setFSshHostId(match.hostId)
  }, [sshProjects, fSshProjectId, fSshHostId, fSshEnabled])

  const scheduleAutoEnabled = runtime?.scheduleEnabled === true
  const itemStatusOf = (item: P1AutomationItem): { label: string; tone: PillTone } => {
    if (!item.enabled) return { label: '已停用', tone: 'muted' }
    if (item.schedule === 'manual') return { label: '仅手动', tone: 'info' }
    if (runtime && !scheduleAutoEnabled) {
      return { label: '调度已关 · 暂不触发', tone: 'warn' }
    }
    return { label: '已启用', tone: 'ok' }
  }
  const runStateLabelForDisplay = (state: string): string =>
    state === 'retry_scheduled' && !scheduleAutoEnabled
      ? '重试已暂停'
      : automationRunLabel(state)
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
  const selectedPermission = selected?.sessionPermission
    ? sessionPermissionMeta(selected.sessionPermission)
    : null
  const selectedPermissionLabel = selected?.sessionPermission
    ? selectedPermission?.label ?? '询问批准'
    : '跟随全局默认'
  const selectedPermissionDetail = selected?.sessionPermission
    ? selectedPermission?.warning
      ? '工具自动执行'
      : selectedPermission?.description ?? '修改与执行前询问'
    : '新会话创建时生效'
  const selectedStatus = selected ? itemStatusOf(selected) : null
  const selectedNextRuns = selected?.nextRunTimes?.length
    ? selected.nextRunTimes.slice(0, 3)
    : selected?.nextRunAt
      ? [selected.nextRunAt]
      : []

  async function copySelectedRrule() {
    const rule = selected?.rrule?.trim()
    if (!rule) return
    try {
      await navigator.clipboard.writeText(`RRULE:${rule}`)
      actions.showToast('已复制 RRULE', `RRULE:${rule}`, 'ok')
    } catch {
      actions.showToast('复制失败', '请选中表达式后手动复制。', 'error')
    }
  }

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
  const editingItem = editingId ? items.find((item) => item.id === editingId) ?? null : null

  const restoreEditReturnFocus = (itemId: string | null) => {
    window.requestAnimationFrame(() => {
      const target =
        (itemId ? editButtonRefs.current.get(itemId) : null) ?? createButtonRef.current
      if (target?.isConnected && !target.disabled) target.focus({ preventScroll: true })
    })
  }

  const closeForm = () => {
    if (createBusy) return
    const returnId = editingId ?? editReturnIdRef.current
    setShowForm(false)
    setEditingId(null)
    setFormError(null)
    restoreEditReturnFocus(returnId)
  }

  const openCreate = () => {
    editReturnIdRef.current = null
    setShowForm(true)
    setEditingId(null)
    setFormError(null)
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
    setFSshEnabled(false)
    setFSshHostId('')
    setFSshProjectId('')
    setFSshEngine('shell')
    setFSshWorktreeId('')
    setFSshRemotePath('')
    setFSshApproval(true)
    setFSshMaxConcurrent('1')
    setSshOptionsError('')
    setItemError('')
  }

  const openEdit = (item: P1AutomationItem) => {
    editReturnIdRef.current = item.id
    setShowForm(true)
    setEditingId(item.id)
    setFormError(null)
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
    const ssh = item.ssh ?? null
    setFSshEnabled(Boolean(ssh))
    setFSshHostId('')
    setFSshProjectId(ssh?.projectId ?? '')
    setFSshEngine(ssh?.engine ?? 'shell')
    setFSshWorktreeId(ssh?.worktreeId ?? '')
    setFSshRemotePath(ssh?.remotePath ?? '')
    setFSshApproval(ssh?.approval !== false)
    setFSshMaxConcurrent(String(ssh?.maxConcurrent ?? 1))
    setSshOptionsError('')
    setSelectedId(item.id)
    setRemoveConfirm(false)
    setItemError('')
  }

  useEffect(() => {
    if (!showForm) return
    const frame = window.requestAnimationFrame(() => {
      formFieldRefs.current.name?.focus({ preventScroll: true })
    })
    return () => window.cancelAnimationFrame(frame)
  }, [showForm, editingId])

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
    const failValidation = (field: AutomationFormField, message: string) => {
      setFormError({ kind: 'validation', field, message })
      window.requestAnimationFrame(() => {
        const target = formFieldRefs.current[field]
        target?.focus({ preventScroll: true })
        target?.scrollIntoView({ block: 'center', inline: 'nearest' })
      })
    }
    if (!automationsEnabled) {
      setFormError({ kind: 'validation', message: '当前后端未开启自动化能力。' })
      return
    }
    const nameValue = fName.trim()
    const instructionValue = fInstruction.trim()
    if (!nameValue || nameValue.length > 120) {
      failValidation('name', '请填写 1 到 120 个字符的任务名称。')
      return
    }
    if (!instructionValue || instructionValue.length > 4000) {
      failValidation('instruction', '请填写 1 到 4000 个字符的执行指令。')
      return
    }
    const ownerTarget = targets.find((target) => targetKeyOf(target) === fOwnerKey)
    if (!ownerTarget) {
      failValidation('owner', '请选择执行对象。')
      return
    }
    const atValue = fAt.trim()
    const rruleValue = fRrule.trim()
    if (fSchedule === 'custom') {
      if (!rruleValue) {
        failValidation(
          'schedule',
          '自定义 RRULE 调度必须填写 rrule，例如 FREQ=WEEKLY;BYDAY=MO,WE,FR;BYHOUR=9;BYMINUTE=0。',
        )
        return
      }
    } else if (fSchedule !== 'manual' && !AT_PATTERN.test(atValue)) {
      failValidation('schedule', '执行时间必须为 HH:MM（24 小时制）。')
      return
    }
    const zoneValue = fTimeZone.trim()
    let validZone = false
    if (zoneValue) {
      try {
        new Intl.DateTimeFormat('zh-CN', { timeZone: zoneValue }).format(new Date())
        validZone = true
      } catch {
        validZone = false
      }
    }
    if (!validZone) {
      failValidation('timezone', '请填写有效的 IANA 时区，例如 Asia/Shanghai。')
      return
    }
    const timeoutValue = Number.parseInt(fTimeout, 10)
    if (!Number.isFinite(timeoutValue) || timeoutValue < 1 || timeoutValue > 3600) {
      failValidation('timeout', '超时时间必须在 1–3600 秒之间。')
      return
    }
    const retryMaxValue = Number.parseInt(fRetryMax, 10)
    if (!Number.isFinite(retryMaxValue) || retryMaxValue < 0 || retryMaxValue > 5) {
      failValidation('retryMax', '失败自动重试次数必须在 0–5 次之间。')
      return
    }
    const retryBackoffValue = Number.parseInt(fRetryBackoff, 10)
    if (!Number.isFinite(retryBackoffValue) || retryBackoffValue < 1 || retryBackoffValue > 3600) {
      failValidation('retryBackoff', '重试间隔必须在 1–3600 秒之间。')
      return
    }
    let weekdayValue: number | undefined
    if (fSchedule === 'weekly') {
      const parsed = Number.parseInt(fWeekday, 10)
      if (!Number.isFinite(parsed) || parsed < 0 || parsed > 7) {
        failValidation('schedule', '每周执行必须选择 0–7 之间的星期（0 为周日）。')
        return
      }
      weekdayValue = parsed
    }
    if (
      formSpace &&
      fProjectIds.some((id) => !(formSpace.projectIds ?? []).includes(id))
    ) {
      failValidation('projects', '所选项目必须属于已选的协作空间。')
      return
    }
    let sshPayload: P1CreateAutomationBody['ssh'] = null
    if (fSshEnabled) {
      const sshProject = sshProjects.find((project) => project.projectId === fSshProjectId)
      if (!sshProject) {
        setFormError({ kind: 'validation', message: '请选择已启用的 SSH 远程项目，或关闭 SSH 远程执行。' })
        return
      }
      if (sshProject.enabled === false) {
        setFormError({ kind: 'validation', message: '所选 SSH 远程项目已停用，请重新启用或改选其他项目。' })
        return
      }
      const worktreeValue = fSshWorktreeId.trim()
      const remotePathValue = fSshRemotePath.trim()
      if (worktreeValue && remotePathValue) {
        setFormError({ kind: 'validation', message: 'SSH 远程工作树 ID 与远端路径只能填写一个。' })
        return
      }
      if (remotePathValue && !remotePathValue.startsWith('/')) {
        setFormError({ kind: 'validation', message: 'SSH 远端路径必须是远程绝对路径（以 / 开头）。' })
        return
      }
      const maxConcurrentValue = Number.parseInt(fSshMaxConcurrent, 10)
      if (!Number.isFinite(maxConcurrentValue) || maxConcurrentValue < 1 || maxConcurrentValue > 10) {
        setFormError({ kind: 'validation', message: 'SSH 并发预算必须是 1 到 10 之间的整数。' })
        return
      }
      sshPayload = {
        projectId: sshProject.projectId,
        engine: fSshEngine,
        worktreeId: worktreeValue || null,
        remotePath: remotePathValue || null,
        approval: fSshApproval,
        maxConcurrent: maxConcurrentValue,
      }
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
      ssh: sshPayload,
      spaceId: formSpace ? formSpace.id : null,
      projectIds: fProjectIds,
      precheck: precheckValue ? { command: precheckValue } : null,
    }
    const payload: P1CreateAutomationBody = {
      ...fieldsPayload,
      ...(precheckValue ? { precheck: { command: precheckValue } } : {}),
    }
    if (!formSpace) delete payload.spaceId
    setCreateBusy(true)
    setFormError(null)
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
        restoreEditReturnFocus(item.id)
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
      setFormError({ kind: 'save', message })
      actions.showToast(editingItem ? '更新失败' : '创建失败', message, 'error')
      if ((caught as { status?: number }).status === 409) void load(true)
    } finally {
      setCreateBusy(false)
    }
  }

  async function refreshRuntimeStatus() {
    try {
      const result = await request<{ runtime: StudioAutomationRuntime }>(
        '/studio/automations/runtime',
      )
      setRuntime(result.runtime)
      setRuntimeError('')
    } catch {
      // Keep the last known scheduler state; run history still carries the
      // authoritative result of an already completed cancellation.
    }
  }

  async function toggleScheduler(next: boolean) {
    if (runtimeBusy || !runtime) return
    const pausedTasks = Math.max(0, Number(runtime.pendingRetryTasks) || 0)
    const pausedRuns = Math.max(0, Number(runtime.pendingRetryRuns) || 0)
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
          ? pausedRuns > 0
            ? `将恢复 ${pausedTasks} 个任务的 ${pausedRuns} 条待执行重试；运行期间每 ${result.runtime.scheduleIntervalMs ?? 5000} ms 检查一次到期任务。`
            : `运行期间每 ${result.runtime.scheduleIntervalMs ?? 5000} ms 检查一次到期任务；停止应用后停止。`
          : pausedRuns > 0
            ? `将暂停 ${pausedTasks} 个任务的 ${pausedRuns} 条待执行重试；重试记录会保留，可逐条取消或重新开启。`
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

  async function cancelAutomationRetry(run: P1AutomationRun) {
    if (!selected || retryCancelBusy || run.state !== 'retry_scheduled') return
    const automationId = selected.id
    const fingerprint = JSON.stringify([automationId, run.runId])
    setRetryCancelBusy(run.runId)
    setRetryActionError('')
    setRetryActionNotice('')
    try {
      const result = await cancelStudioAutomationRetry(
        automationId,
        run.runId,
        retryCancelKeys.keyFor(fingerprint),
      )
      retryCancelKeys.reset()
      setRuns((current) =>
        current.map((entry) =>
          entry.runId === run.runId ? { ...entry, ...result.run } : entry,
        ),
      )
      setRunsTick((tick) => tick + 1)
      setRetryActionNotice(
        `已取消运行 #${run.runId} 的自动重试。原失败记录和其他运行不受影响。`,
      )
      actions.showToast(
        '已取消自动重试',
        `运行 #${run.runId} 不会在计划时刻触发。`,
        'ok',
      )
      await refreshRuntimeStatus()
    } catch (caught) {
      const message = errorText(caught)
      setRetryActionError(message)
      actions.showToast('取消自动重试失败', message, 'error')
      if ((caught as { status?: number }).status === 409) {
        setRunsTick((tick) => tick + 1)
        void refreshRuntimeStatus()
      }
    } finally {
      setRetryCancelBusy('')
    }
  }

  async function cancelAutomationRun(run: P1AutomationRun) {
    if (!selected || cancelRunBusy) return
    const automationId = selected.id
    setCancelRunBusy(run.runId)
    setRunActionError('')
    setRunActionNotice('')
    try {
      const result = await cancelStudioAutomationRun(
        automationId,
        run.runId,
        { reason: 'operator canceled from automation page' },
        cancelRunKeys.keyFor(JSON.stringify([automationId, run.runId, "cancel"])),
      )
      cancelRunKeys.reset()
      setRuns((current) =>
        current.map((entry) => (entry.runId === run.runId ? { ...entry, ...result.run } : entry)),
      )
      setRunsTick((tick) => tick + 1)
      setRunActionNotice(`已取消运行 #${run.runId}；正在执行的本地回合或远程 SSH 任务会收到真实停止信号。`)
      actions.showToast('已取消运行', `运行 #${run.runId} 已标记为已取消。`, 'ok')
      await refreshRuntimeStatus()
    } catch (caught) {
      const message = errorText(caught)
      setRunActionError(message)
      actions.showToast('取消运行失败', message, 'error')
      if ((caught as { status?: number }).status === 409) {
        setRunsTick((tick) => tick + 1)
        void refreshRuntimeStatus()
      }
    } finally {
      setCancelRunBusy('')
    }
  }

  async function decideAutomationRunApproval(run: P1AutomationRun, action: 'approve' | 'reject') {
    if (!selected || approvalBusy) return
    const automationId = selected.id
    setApprovalBusy(run.runId)
    setRunActionError('')
    setRunActionNotice('')
    try {
      const body = { action } as const
      const result = await decideStudioAutomationRunApproval(
        automationId,
        run.runId,
        body,
        approvalKeys.keyFor(JSON.stringify([automationId, run.runId, action])),
      )
      approvalKeys.reset()
      setRuns((current) =>
        current.map((entry) => (entry.runId === run.runId ? { ...entry, ...result.run } : entry)),
      )
      setRunsTick((tick) => tick + 1)
      setRunActionNotice(
        action === 'approve'
          ? `已批准运行 #${run.runId}，后端已开始派发远程 SSH 任务。`
          : `已拒绝运行 #${run.runId}，不会创建远程 SSH 任务。`,
      )
      actions.showToast(action === 'approve' ? '已批准远程运行' : '已拒绝远程运行', `运行 #${run.runId}`, 'ok')
      await refreshRuntimeStatus()
    } catch (caught) {
      const message = errorText(caught)
      setRunActionError(message)
      actions.showToast('审批远程运行失败', message, 'error')
      if ((caught as { status?: number }).status === 409) setRunsTick((tick) => tick + 1)
    } finally {
      setApprovalBusy('')
    }
  }

  async function toggleResidentDaemon(next: boolean) {
    if (residentBusy || !runtime) return
    setResidentBusy(true)
    setRuntimeError('')
    try {
      const result = await pageWrite<{ runtime: StudioAutomationRuntime }>(
        'PATCH',
        '/studio/automations/runtime',
        { residentDaemonEnabled: next },
      )
      setRuntime(result.runtime)
      const daemon = result.runtime.residentDaemon
      actions.showToast(
        next ? '后台常驻守护已开启' : '后台常驻守护已关闭',
        next
          ? daemon?.running
            ? `常驻进程运行中（PID ${daemon.pid}），应用退出后仍会继续调度到期任务。`
            : daemon?.lastError ?? daemon?.isDaemonProcess
              ? `未在当前进程中启动常驻守护：${daemon?.lastError ?? 'daemon 进程内不递归启动'}。`
              : `常驻守护设置已保存；若后台暂未就绪请查看 ${daemon?.logFile ?? '守护日志'}。`
          : '常驻守护已停止；定时任务仅在主应用后端运行期间触发。',
        next ? 'ok' : 'info',
      )
    } catch (caught) {
      const message = errorText(caught)
      setRuntimeError(message)
      actions.showToast('切换后台常驻守护失败', message, 'error')
    } finally {
      setResidentBusy(false)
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
      const label = runStateLabelForDisplay(result.state)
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
  const armedCount = items.filter(
    (item) => item.enabled && item.schedule !== 'manual' && scheduleAutoEnabled,
  ).length
  const validationErrorFor = (field: AutomationFormField) =>
    formError?.kind === 'validation' && formError.field === field ? formError.message : ''
  const searchHitFields = [...new Set([...searchHits.values()].map((hit) => hit.field))]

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
                  setFormError(null)
                  setRemoveConfirm(false)
                }}
              >
                <Clock size={18} />
                <span>自动化</span>
              </button>
            </div>
            <div className="work-feed" ref={workFeedRef}>
              <h3>定时任务</h3>
              {items.map((item) => {
                const itemStatus = itemStatusOf(item)
                const summary = scheduleText(
                  item.schedule,
                  item.at,
                  item.weekday,
                  item.rrule,
                  item.timeZone,
                )
                return (
                  <button
                    type="button"
                    key={item.id}
                    title={`${item.name} · ${summary} · ${targetName(item.owner)}`}
                    aria-current={selected?.id === item.id ? 'true' : undefined}
                    onClick={() => {
                      setSelectedId(item.id)
                      setShowForm(false)
                      setEditingId(null)
                      setFormError(null)
                      setRemoveConfirm(false)
                    }}
                  >
                    <Clock size={15} />
                    <span className="work-feed-copy">
                      <b>{item.name}</b>
                      <span className="work-feed-meta">
                        <span>{item.enabled ? summary : '已停用'}</span>
                        <code>v{item.version}</code>
                        <span
                          className={`work-feed-state${itemStatus.tone === 'warn' ? ' is-warn' : ''}`}
                        >
                          {itemStatus.label}
                        </span>
                      </span>
                    </span>
                  </button>
                )
              })}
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
                    ref={createButtonRef}
                    type="button"
                    className="btn primary"
                    onClick={openCreate}
                    disabled={!automationsEnabled || showForm}
                  >
                    <Plus size={14} />
                    新建定时任务
                  </button>
                </div>
                <small
                  className="ow-caption"
                  title="试运行只产生预演记录；正式运行由受控调度器执行，不会自动放权。"
                >
                  {runtime
                    ? `${armedCount} 个将自动触发 · ${enabledCount} 个规则已启用`
                    : `${enabledCount} 个规则已启用`}{' '}
                  · {browserTimeZone()} · 试运行仅预演，不执行指令
                </small>

                {runtime ? (
                  <>
                  <div
                    className={`page-notice ow-scheduler-notice ${runtime.scheduleEnabled ? '' : 'page-notice--warn'} between`}
                    role="status"
                    data-pending-retry-runs={runtime.pendingRetryRuns ?? 0}
                    title={
                      runtime.scheduleEnabled
                        ? `每 ${runtime.scheduleIntervalMs} ms 检查一次，仅在应用运行时触发。`
                        : runtime.invalidValue
                          ? `环境变量 ${runtime.envVar}=${runtime.configuredValue} 无效；请改为正整数毫秒并重启后端。`
                          : '定时规则仅保存定义，不会自动执行；手动运行仍由应用内推进循环同步。'
                    }
                  >
                    <div className="dt-stack dt-grow ow-scheduler-copy">
                      <span>
                        {runtime.scheduleEnabled
                          ? `定时自动调度已开启 · ${runtime.scheduleIntervalMs} ms`
                          : runtime.invalidValue
                            ? `定时自动调度未开启：${runtime.envVar} 配置无效`
                            : `定时自动调度未开启 · 当前只保存规则定义`}
                      </span>
                      {(runtime.pendingRetryRuns ?? 0) > 0 ? (
                        <small>
                          {runtime.scheduleEnabled
                            ? `关闭后将暂停 ${runtime.pendingRetryTasks} 个任务的 ${runtime.pendingRetryRuns} 条待执行重试，记录会保留。`
                            : `开启后将恢复 ${runtime.pendingRetryTasks} 个任务的 ${runtime.pendingRetryRuns} 条待执行重试。`}
                        </small>
                      ) : null}
                    </div>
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
                    {runtime.residentDaemon ? (
                      <label
                        className="cat-check ow-scheduler-toggle"
                        title="开启后由独立的无头后端进程常驻调度，桌面窗口/主后端退出后仍会按规则触发"
                      >
                        <input
                          type="checkbox"
                          checked={runtime.residentDaemon.enabled}
                          disabled={residentBusy}
                          onChange={(event) => void toggleResidentDaemon(event.target.checked)}
                        />
                        后台常驻守护
                      </label>
                    ) : null}
                  </div>
                  {runtime ? (
                    <small className="muted" data-resident-daemon-status>
                      {runtime.residentDaemon?.running
                        ? `后台常驻守护运行中（PID ${runtime.residentDaemon.pid}，端口 ${runtime.residentDaemon.port}）`
                        : runtime.residentDaemon?.enabled
                          ? `后台常驻守护已启用但未运行${runtime.residentDaemon.lastError ? `：${runtime.residentDaemon.lastError}` : ''}`
                          : '后台常驻守护未开启：应用退出后定时任务不会运行'}
                      {(runtime.queuedRemoteRuns ?? 0) + (runtime.activeRemoteRuns ?? 0) > 0
                        ? ` · SSH 远程运行：${runtime.activeRemoteRuns ?? 0} 个运行中 / ${runtime.queuedRemoteRuns ?? 0} 个排队`
                        : ''}
                      {runtime.recovery && runtime.recovery.failedDispatches > 0 ? ` · 启动恢复处理 ${runtime.recovery.failedDispatches} 条未完成派发` : ''}
                    </small>
                  ) : (
                    <div />
                  )}
                  </>
                ) : runtimeError ? (
                  <p className="page-notice page-notice--warn" role="status">
                    读取定时调度状态失败（{runtimeError}），当前仅手动运行可用。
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
                    noValidate
                  >
                    <div className="between">
                      <div className="row auto-form-title">
                        <h3>{editingId ? '编辑定时任务' : '新建定时任务'}</h3>
                        {editingItem && formError?.kind === 'save' ? (
                          <span className="auto-saved-version">
                            已保存版本 v{editingItem.version}
                          </span>
                        ) : null}
                      </div>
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
                    <div className="cat-pair">
                      <label className="cat-field">
                        <span>名称</span>
                        <input
                          ref={(node) => {
                            formFieldRefs.current.name = node
                          }}
                          value={fName}
                          onChange={(event) => setFName(event.target.value)}
                          maxLength={120}
                          required
                          placeholder="例如 每日构建检查"
                          disabled={createBusy}
                          aria-invalid={Boolean(validationErrorFor('name'))}
                          aria-describedby={
                            validationErrorFor('name') ? 'auto-form-error-name' : undefined
                          }
                        />
                        {validationErrorFor('name') ? (
                          <small id="auto-form-error-name" className="cat-field-error" role="alert">
                            {validationErrorFor('name')}
                          </small>
                        ) : null}
                      </label>
                      <label className="cat-field">
                        <span>执行对象</span>
                        <select
                          ref={(node) => {
                            formFieldRefs.current.owner = node
                          }}
                          value={fOwnerKey}
                          onChange={(event) => setFOwnerKey(event.target.value)}
                          disabled={createBusy}
                          aria-invalid={Boolean(validationErrorFor('owner'))}
                          aria-describedby={
                            validationErrorFor('owner') ? 'auto-form-error-owner' : undefined
                          }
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
                        {validationErrorFor('owner') ? (
                          <small id="auto-form-error-owner" className="cat-field-error" role="alert">
                            {validationErrorFor('owner')}
                          </small>
                        ) : null}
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
                        <div
                          ref={(node) => {
                            formFieldRefs.current.projects = node
                          }}
                          className="page-inline-checks"
                          role="group"
                          aria-label="执行范围（项目）"
                          tabIndex={-1}
                          aria-invalid={Boolean(validationErrorFor('projects'))}
                          aria-describedby={
                            validationErrorFor('projects') ? 'auto-form-error-projects' : undefined
                          }
                        >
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
                        {validationErrorFor('projects') ? (
                          <small
                            id="auto-form-error-projects"
                            className="cat-field-error"
                            role="alert"
                          >
                            {validationErrorFor('projects')}
                          </small>
                        ) : null}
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
                            ref={(node) => {
                              formFieldRefs.current.timezone = node
                            }}
                            value={fTimeZone}
                            onChange={(event) => setFTimeZone(event.target.value)}
                            placeholder="Asia/Shanghai"
                            maxLength={64}
                            required
                            disabled={createBusy}
                            aria-invalid={Boolean(validationErrorFor('timezone'))}
                            aria-describedby={
                              validationErrorFor('timezone') ? 'auto-form-error-timezone' : undefined
                            }
                          />
                          {validationErrorFor('timezone') ? (
                            <small
                              id="auto-form-error-timezone"
                              className="cat-field-error"
                              role="alert"
                            >
                              {validationErrorFor('timezone')}
                            </small>
                          ) : null}
                        </label>
                      )}
                      {fSchedule === 'custom' ? null : (
                        <label className="cat-field">
                          <span>{fSchedule === 'hourly' ? '每小时第几分（HH:MM）' : '执行时间（HH:MM）'}</span>
                          <input
                            ref={(node) => {
                              formFieldRefs.current.schedule = node
                            }}
                            type="time"
                            value={fAt}
                            onChange={(event) => setFAt(event.target.value)}
                            required
                            disabled={createBusy || fSchedule === 'manual'}
                            aria-invalid={Boolean(validationErrorFor('schedule'))}
                            aria-describedby={
                              validationErrorFor('schedule') ? 'auto-form-error-schedule' : undefined
                            }
                          />
                          {validationErrorFor('schedule') ? (
                            <small
                              id="auto-form-error-schedule"
                              className="cat-field-error"
                              role="alert"
                            >
                              {validationErrorFor('schedule')}
                            </small>
                          ) : null}
                        </label>
                      )}
                    </div>
                    {fSchedule === 'weekly' ? (
                      <label className="cat-field">
                        <span>时区（IANA）</span>
                        <input
                          ref={(node) => {
                            formFieldRefs.current.timezone = node
                          }}
                          value={fTimeZone}
                          onChange={(event) => setFTimeZone(event.target.value)}
                          placeholder="Asia/Shanghai"
                          maxLength={64}
                          required
                          disabled={createBusy}
                          aria-invalid={Boolean(validationErrorFor('timezone'))}
                          aria-describedby={
                            validationErrorFor('timezone') ? 'auto-form-error-timezone' : undefined
                          }
                        />
                        {validationErrorFor('timezone') ? (
                          <small
                            id="auto-form-error-timezone"
                            className="cat-field-error"
                            role="alert"
                          >
                            {validationErrorFor('timezone')}
                          </small>
                        ) : null}
                      </label>
                    ) : null}
                    {fSchedule === 'custom' ? (
                      <label className="cat-field">
                        <span>自定义 RRULE（RFC 5545）</span>
                        <input
                          ref={(node) => {
                            formFieldRefs.current.schedule = node
                          }}
                          value={fRrule}
                          onChange={(event) => setFRrule(event.target.value)}
                          placeholder="FREQ=WEEKLY;BYDAY=MO,WE,FR;BYHOUR=9;BYMINUTE=0"
                          maxLength={2048}
                          required
                          disabled={createBusy}
                          aria-invalid={Boolean(validationErrorFor('schedule'))}
                          aria-describedby={
                            validationErrorFor('schedule') ? 'auto-form-error-schedule' : undefined
                          }
                        />
                        {validationErrorFor('schedule') ? (
                          <small
                            id="auto-form-error-schedule"
                            className="cat-field-error"
                            role="alert"
                          >
                            {validationErrorFor('schedule')}
                          </small>
                        ) : null}
                        <small>
                          支持 FREQ=YEARLY/MONTHLY/WEEKLY/DAILY/HOURLY、INTERVAL、BYDAY（含多日）、BYMONTHDAY、BYMONTH、BYHOUR、BYMINUTE、BYSETPOS、WKST、COUNT、UNTIL；时区使用上方 IANA 时区，显示时间由规则推导。
                        </small>
                      </label>
                    ) : null}
                    <small className="page-inline-note">
                      当前周期：
                      {scheduleText(
                        fSchedule,
                        fAt,
                        Number.parseInt(fWeekday, 10),
                        fRrule,
                        fTimeZone,
                      )}{' '}
                      · 时区{' '}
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
                        ref={(node) => {
                          formFieldRefs.current.instruction = node
                        }}
                        rows={3}
                        maxLength={4000}
                        required
                        value={fInstruction}
                        onChange={(event) => setFInstruction(event.target.value)}
                        placeholder="描述执行步骤和期望的输出"
                        disabled={createBusy}
                        aria-invalid={Boolean(validationErrorFor('instruction'))}
                        aria-describedby={
                          validationErrorFor('instruction')
                            ? 'auto-form-error-instruction'
                            : undefined
                        }
                      />
                      {validationErrorFor('instruction') ? (
                        <small
                          id="auto-form-error-instruction"
                          className="cat-field-error"
                          role="alert"
                        >
                          {validationErrorFor('instruction')}
                        </small>
                      ) : null}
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
                          ref={(node) => {
                            formFieldRefs.current.timeout = node
                          }}
                          type="number"
                          min={1}
                          max={3600}
                          step={1}
                          value={fTimeout}
                          onChange={(event) => setFTimeout(event.target.value)}
                          required
                          disabled={createBusy}
                          aria-invalid={Boolean(validationErrorFor('timeout'))}
                          aria-describedby={
                            validationErrorFor('timeout') ? 'auto-form-error-timeout' : undefined
                          }
                        />
                        {validationErrorFor('timeout') ? (
                          <small
                            id="auto-form-error-timeout"
                            className="cat-field-error"
                            role="alert"
                          >
                            {validationErrorFor('timeout')}
                          </small>
                        ) : null}
                      </label>
                    </div>
                    <div className="cat-pair">
                      <label className="cat-field">
                        <span>失败自动重试次数（0–5）</span>
                        <input
                          ref={(node) => {
                            formFieldRefs.current.retryMax = node
                          }}
                          type="number"
                          min={0}
                          max={5}
                          step={1}
                          value={fRetryMax}
                          onChange={(event) => setFRetryMax(event.target.value)}
                          required
                          disabled={createBusy}
                          aria-invalid={Boolean(validationErrorFor('retryMax'))}
                          aria-describedby={
                            validationErrorFor('retryMax') ? 'auto-form-error-retry-max' : undefined
                          }
                        />
                        {validationErrorFor('retryMax') ? (
                          <small
                            id="auto-form-error-retry-max"
                            className="cat-field-error"
                            role="alert"
                          >
                            {validationErrorFor('retryMax')}
                          </small>
                        ) : null}
                      </label>
                      <label className="cat-field">
                        <span>重试间隔（秒，1–3600）</span>
                        <input
                          ref={(node) => {
                            formFieldRefs.current.retryBackoff = node
                          }}
                          type="number"
                          min={1}
                          max={3600}
                          step={1}
                          value={fRetryBackoff}
                          onChange={(event) => setFRetryBackoff(event.target.value)}
                          required
                          disabled={createBusy}
                          aria-invalid={Boolean(validationErrorFor('retryBackoff'))}
                          aria-describedby={
                            validationErrorFor('retryBackoff')
                              ? 'auto-form-error-retry-backoff'
                              : undefined
                          }
                        />
                        {validationErrorFor('retryBackoff') ? (
                          <small
                            id="auto-form-error-retry-backoff"
                            className="cat-field-error"
                            role="alert"
                          >
                            {validationErrorFor('retryBackoff')}
                          </small>
                        ) : null}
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
                    <small
                      className="muted"
                      title="预检命令在首个关联项目根目录通过系统 shell 执行，失败时记为预检失败；自动重试达到上限后停止。"
                    >
                      预检命令在首个关联项目根目录执行；失败时本次运行记为「预检失败」，不会创建会话。试运行只产生预演记录，不执行预检或指令。失败自动重试仅针对正式运行或预检失败，达到上限后停止。
                    </small>
                    <div className="cat-field" data-auto-ssh-section>
                      <div className="page-inline-checks">
                        <label className="cat-check">
                          <input
                            type="checkbox"
                            checked={fSshEnabled}
                            onChange={(event) => setFSshEnabled(event.target.checked)}
                            disabled={createBusy}
                          />
                          SSH 远程执行（通过 SSH 远程项目调度 shell/opencode/pi/dsh，不创建本地模型回合）
                        </label>
                      </div>
                      {fSshEnabled ? (
                        <div className="dt-stack">
                          {sshOptionsError ? (
                            <small className="cat-field-error" role="alert">
                              读取 SSH 选项失败：{sshOptionsError}
                            </small>
                          ) : null}
                          <div className="cat-pair">
                            <label className="cat-field">
                              <span>SSH 主机</span>
                              <select
                                value={fSshHostId}
                                onChange={(event) => {
                                  const nextHost = event.target.value
                                  setFSshHostId(nextHost)
                                  setFSshProjectId((current) =>
                                    sshProjects.some(
                                      (project) =>
                                        project.projectId === current && project.hostId === nextHost,
                                    )
                                      ? current
                                      : '',
                                  )
                                }}
                                disabled={createBusy}
                              >
                                {sshHosts.length === 0 ? <option value="">暂无 SSH 主机</option> : null}
                                {sshHosts.map((host) => (
                                  <option
                                    key={host.hostId}
                                    value={host.hostId}
                                    disabled={host.supported === false}
                                  >
                                    {host.name}{host.supported === false ? '（认证方式不受支持）' : ''}
                                  </option>
                                ))}
                              </select>
                            </label>
                            <label className="cat-field">
                              <span>远程项目</span>
                              <select
                                value={fSshProjectId}
                                onChange={(event) => setFSshProjectId(event.target.value)}
                                disabled={createBusy}
                              >
                                <option value="">请选择远程项目</option>
                                {sshProjects
                                  .filter((project) => project.hostId === fSshHostId)
                                  .map((project) => (
                                    <option
                                      key={project.projectId}
                                      value={project.projectId}
                                      disabled={project.enabled === false}
                                    >
                                      {project.name}{project.code ? ` · ${project.code}` : ''}{project.enabled === false ? '（已停用）' : ''}
                                    </option>
                                  ))}
                              </select>
                            </label>
                          </div>
                          <div className="cat-triple">
                            <label className="cat-field">
                              <span>远程引擎</span>
                              <select
                                value={fSshEngine}
                                onChange={(event) =>
                                  setFSshEngine(event.target.value as typeof fSshEngine)
                                }
                                disabled={createBusy}
                              >
                                <option value="shell">shell（指令作为远程命令文本）</option>
                                <option value="opencode">opencode</option>
                                <option value="pi">pi</option>
                                <option value="dsh">dsh</option>
                              </select>
                            </label>
                            <label className="cat-field">
                              <span>远程工作树 ID（可选）</span>
                              <input
                                value={fSshWorktreeId}
                                onChange={(event) => setFSshWorktreeId(event.target.value)}
                                maxLength={500}
                                placeholder="例如 worktrees/feature 或 /srv/app/sub"
                                disabled={createBusy}
                              />
                            </label>
                            <label className="cat-field">
                              <span>远端绝对路径（可选）</span>
                              <input
                                value={fSshRemotePath}
                                onChange={(event) => setFSshRemotePath(event.target.value)}
                                maxLength={500}
                                placeholder="例如 /srv/app/subdir"
                                disabled={createBusy}
                              />
                            </label>
                          </div>
                          <div className="cat-pair">
                            <label className="cat-field">
                              <span>每远程项目并发预算（1–10）</span>
                              <input
                                type="number"
                                min={1}
                                max={10}
                                step={1}
                                value={fSshMaxConcurrent}
                                onChange={(event) => setFSshMaxConcurrent(event.target.value)}
                                disabled={createBusy}
                              />
                            </label>
                            <div className="page-inline-checks">
                              <label className="cat-check">
                                <input
                                  type="checkbox"
                                  checked={fSshApproval}
                                  onChange={(event) => setFSshApproval(event.target.checked)}
                                  disabled={createBusy}
                                />
                                定时/重试运行需人工批准后再派发远程任务
                              </label>
                            </div>
                          </div>
                          <small className="muted">
                            执行指令会作为远程任务 prompt；工作树 ID 与远端路径只能填一个，路径由后端在派发前校验必须位于远程项目根目录内。手动正式运行视为操作员已批准；并发预算用尽时运行进入排队，由调度循环自动补位。SSH 模式下忽略“定时任务会话权限”。
                          </small>
                        </div>
                      ) : null}
                    </div>
                    <div className="cat-footer auto-form-footer">
                      {formError ? (
                        <div
                          className={`auto-form-error-summary${
                            formError.kind === 'save' ? ' is-save-error' : ''
                          }`}
                          role="alert"
                          data-auto-form-error={formError.kind}
                        >
                          <CircleAlert size={15} aria-hidden="true" />
                          <span className="stack">
                            <b>
                              {formError.kind === 'save'
                                ? '保存失败，当前修改已保留'
                                : '请修正表单中标记的内容'}
                            </b>
                            <small>{formError.message}</small>
                          </span>
                          {formError.kind === 'save' ? (
                            <button type="submit" className="btn" data-retry-save>
                              重试保存
                            </button>
                          ) : null}
                        </div>
                      ) : null}
                      <div className="auto-form-footer-actions">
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

                {query.trim() && !loading ? (
                  <div className="auto-search-summary" role="status" data-auto-search-summary>
                    <Search size={13} aria-hidden="true" />
                    <span>
                      找到 <b>{visible.length}</b> 个任务
                      {visible.length > 0 && searchHitFields.length > 0
                        ? ` · 命中${searchHitFields.join('、')}`
                        : visible.length === 0
                          ? ' · 可清空搜索或调整筛选'
                          : ''}
                    </span>
                  </div>
                ) : null}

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
                      const itemStatus = itemStatusOf(item)
                      const searchHit = searchHits.get(item.id)
                      return (
                        <div
                          ref={current ? selectedListRowRef : undefined}
                          className={`dt-item ow-task ${current ? 'dt-selected' : ''}`}
                          key={item.id}
                          data-automation-id={item.id}
                        >
                          <button
                            type="button"
                            className="dt-task"
                            aria-pressed={current}
                            onClick={() => {
                              setSelectedId(item.id)
                              setShowForm(false)
                              setEditingId(null)
                              setFormError(null)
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
                              {searchHit ? (
                                <small
                                  className="auto-search-hit"
                                  title={`命中${searchHit.field}：${searchHit.value}`}
                                >
                                  命中{searchHit.field}：{searchHit.before}
                                  <mark>{searchHit.match}</mark>
                                  {searchHit.after}
                                </small>
                              ) : null}
                            </span>
                            <span className="dt-stack dt-trigger">
                              <span>
                                {scheduleText(
                                  item.schedule,
                                  item.at,
                                  item.weekday,
                                  item.rrule,
                                  item.timeZone,
                                )}
                              </span>
                              <small>
                                {item.schedule === 'manual'
                                  ? '仅手动触发'
                                  : nextRunText(item.nextRunAt)}
                              </small>
                            </span>
                            <span className="dt-stack ow-outcome">
                              <span data-dt-state={itemStatus.label}>
                                {itemStatus.label}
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
                              ref={(node) => {
                                if (node) editButtonRefs.current.set(item.id, node)
                                else editButtonRefs.current.delete(item.id)
                              }}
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
                      <Pill tone={selectedStatus?.tone ?? 'muted'}>
                        {selectedStatus?.label ?? '已停用'}
                      </Pill>
                      <Pill tone={selected.schedule === 'manual' ? 'muted' : 'info'}>
                        {scheduleText(
                          selected.schedule,
                          selected.at,
                          selected.weekday,
                          selected.rrule,
                          selected.timeZone,
                        )}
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
                        ref={deleteButtonRef}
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
                          <b>删除此任务和 {runs.length} 条运行记录？</b>
                          <small>
                            {selected.name} · 定义 v{selected.version} · 该操作不可撤销
                          </small>
                        </span>
                        <button
                          ref={cancelRemoveRef}
                          type="button"
                          className="btn"
                          onClick={() => {
                            setRemoveConfirm(false)
                            window.requestAnimationFrame(() => {
                              deleteButtonRef.current?.focus({ preventScroll: true })
                            })
                          }}
                          disabled={!!itemBusy}
                          data-initial-focus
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
                          {itemBusy === `delete:${selected.id}`
                            ? '删除中…'
                            : '删除任务和运行记录'}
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
                      <div className="ow-schedule-detail">
                        <div className="ow-schedule-summary">
                          <span>周期</span>
                          <b>
                            {scheduleText(
                              selected.schedule,
                              selected.at,
                              selected.weekday,
                              selected.rrule,
                              selected.timeZone,
                            )}
                          </b>
                          <small>时区：{selected.timeZone}</small>
                        </div>
                        {selectedNextRuns.length > 0 ? (
                          <div className="ow-next-runs" data-next-runs>
                            <span>接下来三次</span>
                            <ol>
                              {selectedNextRuns.map((iso) => (
                                <li key={iso}>{formatDateTime(iso)}</li>
                              ))}
                            </ol>
                            {!scheduleAutoEnabled ? (
                              <small>当前自动调度未开启，以上为规则计划时刻。</small>
                            ) : null}
                          </div>
                        ) : null}
                        {selected.schedule === 'custom' && selected.rrule ? (
                          <details className="ow-raw-rrule">
                            <summary>高级：查看 RRULE 表达式</summary>
                            <div className="ow-raw-rrule__body">
                              <code>RRULE:{selected.rrule}</code>
                              <button
                                type="button"
                                className="btn"
                                onClick={() => void copySelectedRrule()}
                              >
                                <Copy size={13} aria-hidden="true" />
                                复制表达式
                              </button>
                            </div>
                          </details>
                        ) : null}
                      </div>
                      <div className="page-auto-dates">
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
                        <div
                          className="page-notice page-notice--warn between auto-retry-summary"
                          role="status"
                          data-pending-retry
                        >
                          <span className="dt-grow">
                            {scheduleAutoEnabled
                              ? `有 ${pendingRetryRuns.length} 条运行等待自动重试，由定时调度器在计划时刻触发。`
                              : `有 ${pendingRetryRuns.length} 条重试已暂停：定时自动调度当前关闭，不会在计划时刻触发。`}
                            停用任务会取消待执行重试，完成或取消前无法删除任务。
                          </span>
                          <div className="auto-retry-actions">
                            {!scheduleAutoEnabled && runtime?.settingControllable ? (
                              <button
                                type="button"
                                className="btn"
                                onClick={() => void toggleScheduler(true)}
                                disabled={runtimeBusy}
                              >
                                {runtimeBusy ? '开启中…' : '开启定时调度'}
                              </button>
                            ) : null}
                            {latestRetryRun ? (
                              <button
                                type="button"
                                className="btn"
                                onClick={() => void cancelAutomationRetry(latestRetryRun)}
                                disabled={!!retryCancelBusy}
                                data-cancel-retry={latestRetryRun.runId}
                                title={`取消运行 #${latestRetryRun.runId} 的自动重试`}
                              >
                                {retryCancelBusy === latestRetryRun.runId ? (
                                  <Loader2 className="page-spin" size={14} />
                                ) : (
                                  <X size={14} />
                                )}
                                {retryCancelBusy === latestRetryRun.runId
                                  ? '取消中…'
                                  : '取消重试'}
                              </button>
                            ) : null}
                          </div>
                        </div>
                      ) : null}
                      {latestFailedRun || latestRetryRun ? (
                        <div
                          className="page-notice page-notice--error auto-failure-banner"
                          role="alert"
                        >
                          {latestFailedRun ? (
                            <>
                              <b>
                                最近一次正式运行未成功：{runStateLabelForDisplay(latestFailedRun.state)} · #
                                {latestFailedRun.runId}
                              </b>
                              {latestFailedRun.error ? (
                                <span>{latestFailedRun.error}</span>
                              ) : null}
                            </>
                          ) : null}
                          {latestRetryRun ? (
                            <>
                              <span>
                                {scheduleAutoEnabled ? '已计划自动重试' : '重试已暂停'} #
                                {latestRetryRun.runId}（第{' '}
                                {(latestRetryRun as AutomationRunView).retryAttempt ?? 1} 次）· 计划时刻{' '}
                                {latestRetryRun.scheduledAt
                                  ? formatDateTime(latestRetryRun.scheduledAt)
                                  : '—'}{' '}
                                ·{' '}
                                {scheduleAutoEnabled
                                  ? '等待定时调度器触发；停用任务会取消该重试。'
                                  : '定时自动调度未开启，开启后才会触发。'}
                              </span>
                              <div className="auto-retry-actions">
                                {!scheduleAutoEnabled && runtime?.settingControllable ? (
                                  <button
                                    type="button"
                                    className="btn"
                                    onClick={() => void toggleScheduler(true)}
                                    disabled={runtimeBusy}
                                  >
                                    {runtimeBusy ? '开启中…' : '开启定时调度'}
                                  </button>
                                ) : null}
                                <button
                                  type="button"
                                  className="btn"
                                  onClick={() => void cancelAutomationRetry(latestRetryRun)}
                                  disabled={!!retryCancelBusy}
                                  data-cancel-retry={latestRetryRun.runId}
                                >
                                  {retryCancelBusy === latestRetryRun.runId ? (
                                    <Loader2 className="page-spin" size={14} />
                                  ) : (
                                    <X size={14} />
                                  )}
                                  {retryCancelBusy === latestRetryRun.runId
                                    ? '取消中…'
                                    : '取消重试'}
                                </button>
                              </div>
                            </>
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
                      {retryActionNotice ? (
                        <p
                          className="page-notice auto-retry-feedback"
                          role="status"
                          data-retry-feedback="success"
                        >
                          {retryActionNotice}
                        </p>
                      ) : null}
                      {retryActionError ? (
                        <p
                          className="page-notice page-notice--error auto-retry-feedback"
                          role="alert"
                          data-retry-feedback="error"
                        >
                          取消自动重试失败：{retryActionError}
                        </p>
                      ) : null}
                      <div className="dt-wrap ow-simulate">
                        <div className="dt-stack dt-grow">
                          <details
                            className={`ow-run-scope${selectedPermission?.warning ? ' is-warning' : ''}`}
                          >
                            <summary
                              data-permission-summary
                              title="展开项目范围并修改权限"
                            >
                              <ShieldCheck size={13} aria-hidden="true" />
                              <b>{selected.projectIds.length} 个项目</b>
                              <span>{selectedPermissionLabel}</span>
                              <span>{selectedPermissionDetail}</span>
                              <ChevronDown
                                className="ow-scope-chevron"
                                size={13}
                                aria-hidden="true"
                              />
                            </summary>
                            <div className="ow-scope-details">
                              {selected.projectIds.length > 0 ? (
                                <div className="ow-scope-projects">
                                  {selected.projectIds.map((id) => (
                                    <span className="ow-scope-project" key={id}>
                                      <b>{projectName(id)}</b>
                                      <code>{projectCode(id)}</code>
                                    </span>
                                  ))}
                                </div>
                              ) : (
                                <small>未限定项目范围。</small>
                              )}
                              <div className="ow-scope-actions">
                                <button
                                  type="button"
                                  className="btn"
                                  onClick={() => openEdit(selected)}
                                  disabled={!!itemBusy || !automationsEnabled}
                                >
                                  <Pencil size={13} />
                                  修改权限
                                </button>
                              </div>
                            </div>
                          </details>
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

                    {runActionNotice ? (
                      <small className="muted" role="status">
                        {runActionNotice}
                      </small>
                    ) : null}
                    {runActionError ? <ErrorLine message={runActionError} /> : null}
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
                        暂无运行记录。试运行仅预演，不执行指令；正式运行由受控调度器执行。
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
                                {runStateLabelForDisplay(run.state)}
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
                              {run.sshTaskId || run.sshTask || run.approvalRequired ? (
                                <div className="dt-stack">
                                  {run.approvalRequired ? (
                                    <small className="muted">
                                      {run.state === 'awaiting_approval'
                                        ? '等待人工批准：批准后才会创建远程 SSH 任务。'
                                        : run.approvalDecidedAt
                                          ? `审批：${run.approvalReason ?? '已处理'}`
                                          : '该运行需要人工批准。'}
                                    </small>
                                  ) : null}
                                  {run.sshTaskId ? (
                                    <small className="muted">
                                      远程 SSH 任务 {run.sshTaskId}
                                      {run.sshTask ? ` · ${run.sshTask.state}${typeof run.sshTask.exitCode === 'number' ? ` · exit ${run.sshTask.exitCode}` : ''}` : ''}
                                      {run.sshTask?.timedOut ? ' · 超时' : ''}
                                    </small>
                                  ) : null}
                                  {run.sshTask?.reason ? (
                                    <small className="muted">远程任务说明：{run.sshTask.reason}</small>
                                  ) : null}
                                  {run.sshTask?.output ? (
                                    <details className="auto-precheck-output">
                                      <summary>
                                        查看远程任务日志{run.sshTask.truncated ? '（已截断尾部）' : ''}
                                      </summary>
                                      <div className="auto-precheck-stream">
                                        <span>output</span>
                                        <pre>{run.sshTask.output}</pre>
                                      </div>
                                    </details>
                                  ) : null}
                                </div>
                              ) : null}
                              {run.state === 'retry_scheduled' ? (
                                <small className="muted">
                                  {scheduleAutoEnabled
                                    ? '等待自动重试：定时调度器会在计划时刻触发本次重试。'
                                    : '重试已暂停：定时自动调度当前关闭，开启后才会触发本次重试。'}
                                  停用任务会取消该重试。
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
                              <div className="dt-wrap auto-run-actions">
                                <button
                                  type="button"
                                  className="btn"
                                  onClick={() => void runAutomation(selected, true)}
                                  disabled={!!runBusy || !automationsEnabled}
                                  title="仅生成一条预演记录，不执行指令，也不会取消现有自动重试"
                                >
                                  <Play size={14} />
                                  仅生成预演
                                </button>
                                {run.state === 'retry_scheduled' ? (
                                  <button
                                    type="button"
                                    className="btn"
                                    onClick={() => void cancelAutomationRetry(run)}
                                    disabled={!!retryCancelBusy}
                                    data-cancel-retry={run.runId}
                                  >
                                    {retryCancelBusy === run.runId ? (
                                      <Loader2 className="page-spin" size={14} />
                                    ) : (
                                      <X size={14} />
                                    )}
                                    {retryCancelBusy === run.runId ? '取消中…' : '取消重试'}
                                  </button>
                                ) : null}
                                {run.state === 'awaiting_approval' ? (
                                  <>
                                    <button
                                      type="button"
                                      className="btn primary"
                                      onClick={() => void decideAutomationRunApproval(run, 'approve')}
                                      disabled={!!approvalBusy}
                                      data-approve-run={run.runId}
                                    >
                                      {approvalBusy === run.runId ? (
                                        <Loader2 className="page-spin" size={14} />
                                      ) : (
                                        <Play size={14} />
                                      )}
                                      批准并派发
                                    </button>
                                    <button
                                      type="button"
                                      className="btn"
                                      onClick={() => void decideAutomationRunApproval(run, 'reject')}
                                      disabled={!!approvalBusy}
                                      data-reject-run={run.runId}
                                    >
                                      <X size={14} />
                                      拒绝
                                    </button>
                                  </>
                                ) : null}
                                {['awaiting_approval', 'dispatching', 'queued', 'running'].includes(run.state) ? (
                                  <button
                                    type="button"
                                    className="btn"
                                    onClick={() => void cancelAutomationRun(run)}
                                    disabled={!!cancelRunBusy}
                                    data-cancel-run={run.runId}
                                  >
                                    {cancelRunBusy === run.runId ? (
                                      <Loader2 className="page-spin" size={14} />
                                    ) : (
                                      <X size={14} />
                                    )}
                                    {cancelRunBusy === run.runId ? '取消中…' : '取消运行'}
                                  </button>
                                ) : null}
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
