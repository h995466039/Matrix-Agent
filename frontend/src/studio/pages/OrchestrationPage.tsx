import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type CSSProperties,
  type FormEvent,
} from 'react'
import {
  ArrowLeft,
  Boxes,
  Check,
  ChevronDown,
  Circle,
  Clock,
  FolderGit2,
  History,
  Link2,
  ListTree,
  Loader2,
  MessageSquare,
  Pause,
  Play,
  Plus,
  RefreshCw,
  Settings,
  Shield,
  Sparkles,
  Square,
  Users,
  Workflow,
  X,
} from 'lucide-react'
import {
  applyStudioWorkflowRunAction,
  createStudioWorkflow,
  createStudioWorkflowPlan,
  createStudioWorkflowRun,
  getStudioWorkflowRun,
  listLegacySpaces,
  listStudioWorkflowRunEvents,
  listStudioWorkflows,
  type P1CreateWorkflowBody,
  type P1LegacySpace,
  type P1TargetKey,
  type P1WorkflowDefinition,
  type P1WorkflowPlanBody,
  type P1WorkflowPlanResult,
  type P1WorkflowRun,
  type P1WorkflowRunActionBody,
  type P1WorkflowRunEvent,
  type P1WorkflowRunStep,
  type P1WorkflowScope,
  type P1WorkflowStepDef,
} from '../../features/studio/p1/p1Api'
import { useStudio, useStudioActions } from '../store'
import { errorText, isDraftKey, targetKeyOf } from '../types'
import {
  ErrorLine,
  LoadingLine,
  PageDialog,
  Pill,
  formatClock,
  useIdempotencyKey,
} from './ui'

const ACTIVE_RUN_STATES = ['planning', 'queued', 'running', 'paused', 'waiting_decision', 'waiting_reply']
const TERMINAL_RUN_STATES = new Set(['completed', 'stopped', 'failed', 'rejected', 'canceled'])
const RECENT_RUNS_KEY = 'matrix.studio.orchestration.recentRuns'

const RUN_LABELS: Record<string, string> = {
  planning: '规划中',
  planned: '草案',
  previewed: '预演计划（未执行）',
  queued: '已排队',
  running: '运行中',
  paused: '已暂停',
  waiting_decision: '等待决策',
  waiting_reply: '等待答复',
  completed: '已完成',
  stopped: '已停止',
  failed: '失败',
  rejected: '已退回',
  canceled: '已取消',
}

const STEP_LABELS: Record<string, string> = {
  pending: '等待中',
  queued: '已排队',
  dispatching: '提交中',
  running: '运行中',
  stopping: '停止中',
  waiting_reply: '等待答复',
  waiting_decision: '等待决策',
  completed: '已完成',
  failed: '失败',
  stopped: '已停止',
  rejected: '已退回',
  canceled: '已取消',
  skipped: '已跳过',
  unknown: '待核对',
}

const ACTION_LABELS: Record<string, string> = {
  pause: '暂停',
  resume: '继续',
  stop: '停止',
  message: '发送消息',
  retry: '重试',
  approve: '批准',
  reject: '退回',
}

const EVENT_LABELS: Record<string, string> = {
  planning: '规划',
  preview: '预演',
  dispatch: '派发',
  gate: '决策门',
  message: '消息',
  retry: '重试',
  pause: '暂停',
  resume: '继续',
  stop: '停止',
  approve: '批准',
  reject: '退回',
  result: '结果',
  worker: '执行',
  failed: '失败',
  skipped: '已跳过',
}

const APPROVAL_LABELS: Record<string, string> = {
  auto: '按目标审批',
  before_summary: '汇总前审批',
  none: '全程自动',
}

function isConflictError(error: unknown): boolean {
  if (!error || typeof error !== 'object') return false
  const candidate = error as { status?: number; code?: string }
  return (
    candidate.status === 409 ||
    candidate.code === 'VERSION_CONFLICT' ||
    candidate.code === 'ATTEMPT_STALE'
  )
}

const PLAN_SAMPLES: Array<[string, string]> = [
  ['跨仓排查', '排查重复下单与退款回调，分项目回放，再由审查助手汇总风险。'],
  ['灰度发布', '核对交易服务和支付平台的发布变更，等我批准后起草灰度公告。'],
  ['回归测试', '并行检查所有项目的回归用例，列出失败样例和复现步骤。'],
]

interface RecentRun {
  runId: string
  title: string
  state: string
  at: number
}

function readRecentRuns(): RecentRun[] {
  try {
    const raw = window.localStorage.getItem(RECENT_RUNS_KEY)
    if (!raw) return []
    const parsed = JSON.parse(raw) as unknown
    if (!Array.isArray(parsed)) return []
    return parsed
      .filter(
        (item): item is RecentRun =>
          !!item &&
          typeof item === 'object' &&
          typeof (item as RecentRun).runId === 'string' &&
          (item as RecentRun).runId.length > 0,
      )
      .slice(0, 12)
  } catch {
    return []
  }
}

function writeRecentRuns(runs: RecentRun[]): void {
  try {
    window.localStorage.setItem(RECENT_RUNS_KEY, JSON.stringify(runs.slice(0, 12)))
  } catch {
    // storage unavailable
  }
}

function runStateLabel(state?: string | null): string {
  if (!state) return '未知'
  return RUN_LABELS[state] ?? state
}

function stepStateLabel(state?: string | null): string {
  if (!state) return '等待中'
  return STEP_LABELS[state] ?? state
}

function approvalLabel(value?: string | null): string {
  if (!value) return '—'
  return APPROVAL_LABELS[value] ?? value
}

function formatOutput(value: unknown): string {
  if (value === null || value === undefined) return ''
  if (typeof value === 'string') return value
  if (typeof value === 'number' || typeof value === 'boolean') return String(value)
  try {
    return JSON.stringify(value, null, 2) ?? String(value)
  } catch {
    return String(value)
  }
}

function eventTone(kind: string): string {
  if (['dispatch', 'message', 'retry', 'worker', 'preview'].includes(kind)) return 'worker'
  if (['approve', 'result', 'resume'].includes(kind)) return 'result'
  if (['gate', 'pause', 'reject', 'stop', 'failed', 'skipped', 'hold'].includes(kind)) return 'hold'
  return 'matrix'
}

function defaultSteps(owner: P1TargetKey | null, projectId: string): P1WorkflowStepDef[] {
  const ownerKey: P1TargetKey = owner ?? { kind: 'agent', id: '', version: 1 }
  return [
    {
      id: 'INV',
      title: '调查问题范围',
      owner: ownerKey,
      projectId,
      output: '调查结论与关键证据',
      dependsOn: [],
      gate: false,
    },
    {
      id: 'SUM',
      title: '汇总并给出建议',
      owner: ownerKey,
      projectId,
      output: '最终汇总与建议',
      dependsOn: ['INV'],
      gate: false,
    },
  ]
}

interface DiagramItem {
  id: string
  title: string
  subtitle: string
  stateLabel: string
  done: boolean
  live: boolean
  gate: boolean
}

interface DefStepDraft {
  id: string
  title: string
  ownerKey: string
  projectId: string
  output: string
  dependsOn: string[]
  gate: boolean
}

function p1KeyOfTarget(target: { kind: string; id: string; version: number }): string {
  return `${target.kind}:${target.id}:${target.version}`
}

function targetFromKey(
  key: string,
  targets: Array<{ kind: string; id: string; version: number }>,
): P1TargetKey | null {
  if (!key) return null
  const matched = targets.find((target) => p1KeyOfTarget(target) === key)
  if (matched) {
    return {
      kind: matched.kind as P1TargetKey['kind'],
      id: matched.id,
      version: matched.version,
    }
  }
  const parts = key.split(':')
  if (parts.length < 3) return null
  const version = Number(parts[parts.length - 1])
  const kind = parts[0]
  if (
    !Number.isFinite(version) ||
    !kind ||
    !['model', 'engine', 'agent', 'bot', 'team'].includes(kind)
  ) {
    return null
  }
  return {
    kind: kind as P1TargetKey['kind'],
    id: parts.slice(1, -1).join(':'),
    version,
  }
}

function stepsToDrafts(steps: P1WorkflowStepDef[]): DefStepDraft[] {
  return steps.map((step) => ({
    id: step.id,
    title: step.title,
    ownerKey: p1KeyOfTarget(step.owner),
    projectId: step.projectId,
    output: step.output,
    dependsOn: [...(step.dependsOn ?? [])],
    gate: Boolean(step.gate),
  }))
}

function draftToStepDef(
  step: DefStepDraft,
  targets: Array<{ kind: string; id: string; version: number }>,
): P1WorkflowStepDef {
  const owner =
    targetFromKey(step.ownerKey, targets) ?? { kind: 'agent', id: '', version: 1 }
  return {
    id: step.id.trim(),
    title: step.title.trim(),
    owner,
    projectId: step.projectId.trim(),
    output: step.output.trim(),
    dependsOn: step.dependsOn.filter(Boolean),
    gate: step.gate,
  }
}

function draftStepsJson(
  steps: DefStepDraft[],
  targets: Array<{ kind: string; id: string; version: number }>,
): string {
  return JSON.stringify(
    steps.map((step) => draftToStepDef(step, targets)),
    null,
    2,
  )
}

function StepDiagram({
  items,
  depsOf,
  selectedId,
  onSelect,
}: {
  items: DiagramItem[]
  depsOf: (id: string) => string[] | undefined
  selectedId: string | null
  onSelect: (id: string) => void
}) {
  const byId = new Map(items.map((item) => [item.id, item]))
  const depth = new Map<string, number>()
  const visiting = new Set<string>()
  const depthOf = (id: string): number => {
    const existing = depth.get(id)
    if (existing !== undefined) return existing
    if (visiting.has(id)) return 0
    visiting.add(id)
    let value = 0
    for (const dep of depsOf(id) ?? []) {
      if (byId.has(dep)) value = Math.max(value, depthOf(dep) + 1)
    }
    visiting.delete(id)
    depth.set(id, value)
    return value
  }
  for (const item of items) depthOf(item.id)
  const maxDepth = items.length ? Math.max(...items.map((item) => depth.get(item.id) ?? 0)) : 0
  const levels: DiagramItem[][] = Array.from({ length: maxDepth + 1 }, () => [])
  for (const item of items) levels[depth.get(item.id) ?? 0]!.push(item)

  const rowHeight = 87
  const positions = new Map<string, { x: number; y: number }>()
  levels.forEach((row, levelIndex) => {
    row.forEach((item, index) => {
      positions.set(item.id, {
        x: ((index + 0.5) * 1000) / Math.max(1, row.length),
        y: levelIndex * rowHeight,
      })
    })
  })

  const edges: Array<{ key: string; d: string; cls: string }> = []
  for (const item of items) {
    for (const dep of depsOf(item.id) ?? []) {
      const from = positions.get(dep)
      const to = positions.get(item.id)
      if (!from || !to) continue
      const parent = byId.get(dep)
      const y = from.y + 62
      const adjacent = (depth.get(dep) ?? 0) + 1 === (depth.get(item.id) ?? 0)
      const route = adjacent
        ? `C ${from.x} ${y + 17} ${to.x} ${to.y - 17} ${to.x} ${to.y}`
        : `V${y + 12} H2 V${to.y - 12} H${to.x} V${to.y}`
      const cls = parent?.done ? (item.live ? 'af-transit' : 'dt-sent') : ''
      edges.push({ key: `${dep}->${item.id}`, d: `M${from.x} ${y} ${route}`, cls })
    }
  }

  const columnCount = Math.max(1, ...levels.map((row) => row.length))
  const height = Math.max(1, levels.length) * rowHeight - 25

  return (
    <div className="dt-map">
      {items.length === 0 ? (
        <div className="dt-blank">尚无步骤，等待计划生成。</div>
      ) : (
        <div
          className="dt-network"
          style={{ minWidth: columnCount * (columnCount > 2 ? 130 : 165) }}
        >
          <svg aria-hidden="true" viewBox={`0 0 1000 ${height}`} preserveAspectRatio="none">
            {edges.map((edge) => (
              <path
                key={edge.key}
                d={edge.d}
                className={edge.cls || undefined}
                vectorEffect="non-scaling-stroke"
              />
            ))}
          </svg>
          {levels.map((row, levelIndex) => (
            <div className="dt-layer" key={levelIndex}>
              {row.map((item) => (
                <div className="dt-cell" key={item.id}>
                  <button
                    type="button"
                    className="dt-node"
                    data-live={item.live ? '' : undefined}
                    aria-pressed={selectedId === item.id}
                    onClick={() => onSelect(item.id)}
                    title={`${item.title} · ${item.stateLabel}`}
                  >
                    <span className="dt-node-mark" data-dt-state={item.stateLabel}>
                      {item.done ? (
                        <Check size={16} />
                      ) : item.gate ? (
                        <Shield size={16} />
                      ) : (
                        <Circle size={15} />
                      )}
                    </span>
                    <span className="dt-stack dt-grow">
                      <b className="ellipsis" title={item.title}>
                        {item.title}
                      </b>
                      <small className="ellipsis">{item.subtitle}</small>
                    </span>
                    <small data-dt-state={item.stateLabel}>{item.stateLabel}</small>
                  </button>
                </div>
              ))}
            </div>
          ))}
        </div>
      )}
    </div>
  )
}

type RunActionKind = 'pause' | 'resume' | 'stop' | 'message' | 'retry' | 'approve' | 'reject'

export default function OrchestrationPage() {
  const actions = useStudioActions()
  const targets = useStudio((s) => s.targets)
  const projects = useStudio((s) => s.projects)
  const storeSpaces = useStudio((s) => s.spaces)
  const capabilities = useStudio((s) => s.capabilities)
  const activeTab = useStudio((s) => s.activeTab)
  const conversationId = activeTab && !isDraftKey(activeTab) ? activeTab : null
  const workflowsEnabled = capabilities?.features?.workflows !== false

  const [tab, setTab] = useState<'runs' | 'definitions'>('runs')

  const [legacySpaces, setLegacySpaces] = useState<P1LegacySpace[]>([])
  const [spacesError, setSpacesError] = useState('')

  const [definitions, setDefinitions] = useState<P1WorkflowDefinition[]>([])
  const [defsLoading, setDefsLoading] = useState(true)
  const [defsError, setDefsError] = useState('')
  const [selectedDefId, setSelectedDefId] = useState<string | null>(null)
  const [showDefForm, setShowDefForm] = useState(false)
  const [defBusy, setDefBusy] = useState('')
  const [defName, setDefName] = useState('')
  const [defOwnerKey, setDefOwnerKey] = useState('')
  const [defSpaceId, setDefSpaceId] = useState('')
  const [defProjectIds, setDefProjectIds] = useState<string[]>([])
  const [defGoal, setDefGoal] = useState('')
  const [defSteps, setDefSteps] = useState<DefStepDraft[]>([])
  const [defStepsText, setDefStepsText] = useState('')
  const [defJsonDirty, setDefJsonDirty] = useState(false)
  const [defAdvancedOpen, setDefAdvancedOpen] = useState(false)
  const [defFormError, setDefFormError] = useState('')
  const defKeys = useIdempotencyKey('studio-workflow')

  const [goal, setGoal] = useState('')
  const [spaceId, setSpaceId] = useState('')
  const [scopeMode, setScopeMode] = useState<P1WorkflowScope['mode']>('all')
  const [selectedProjectIds, setSelectedProjectIds] = useState<string[]>([])
  const [workersMode, setWorkersMode] = useState<P1WorkflowPlanBody['workers']['mode']>('auto')
  const [workerTargetKey, setWorkerTargetKey] = useState('')
  const [approval, setApproval] = useState<P1WorkflowPlanBody['approval']>('auto')
  const [planExecute, setPlanExecute] = useState(false)
  const [planBusy, setPlanBusy] = useState<'' | 'plan'>('')
  const [formError, setFormError] = useState('')
  const planKeys = useIdempotencyKey('workflow-plan')

  const [recentRuns, setRecentRuns] = useState<RecentRun[]>(readRecentRuns)
  const [selectedRunId, setSelectedRunId] = useState<string | null>(null)
  const [run, setRun] = useState<P1WorkflowRun | null>(null)
  const [events, setEvents] = useState<P1WorkflowRunEvent[]>([])
  const [runLoading, setRunLoading] = useState(false)
  const [runError, setRunError] = useState('')
  const [selectedStepId, setSelectedStepId] = useState<string | null>(null)
  const [note, setNote] = useState('')
  const [actionBusy, setActionBusy] = useState('')
  const [actionError, setActionError] = useState('')
  const actionInFlightRef = useRef(false)
  const actionKeys = useIdempotencyKey('workflow-action')

  const loadDefinitions = useCallback(
    async (quiet = false) => {
      if (!quiet) setDefsLoading(true)
      try {
        const result = await listStudioWorkflows()
        setDefinitions(Array.isArray(result.items) ? result.items : [])
        setDefsError('')
      } catch (caught) {
        const message = errorText(caught)
        setDefsError(message)
        if (!quiet) actions.showToast('加载工作流定义失败', message, 'error')
      } finally {
        if (!quiet) setDefsLoading(false)
      }
    },
    [actions],
  )

  useEffect(() => {
    void loadDefinitions()
    let cancelled = false
    listLegacySpaces()
      .then((result) => {
        if (!cancelled) {
          setLegacySpaces(Array.isArray(result.items) ? result.items : [])
          setSpacesError('')
        }
      })
      .catch((caught) => {
        if (!cancelled) setSpacesError(errorText(caught))
      })
    return () => {
      cancelled = true
    }
  }, [loadDefinitions])

  const spaceOptions = useMemo(() => {
    const map = new Map<string, P1LegacySpace>()
    for (const space of storeSpaces) {
      map.set(space.id, { id: space.id, name: space.name, projectIds: space.projectIds })
    }
    for (const space of legacySpaces) map.set(space.id, space)
    return [...map.values()]
  }, [storeSpaces, legacySpaces])

  const currentSpace = spaceOptions.find((space) => space.id === spaceId) ?? null
  const currentDefSpace = spaceOptions.find((space) => space.id === defSpaceId) ?? null

  const planProjectOptions = useMemo(() => {
    const ids = currentSpace?.projectIds ?? []
    return ids.map((id) => {
      const project = projects.find((item) => item.id === id)
      return { id, name: project?.name ?? id, code: project?.code ?? id }
    })
  }, [currentSpace, projects])
  const planProjectsAvailable = planProjectOptions.length > 0

  const defProjectOptions = useMemo(() => {
    if (currentDefSpace) {
      return (currentDefSpace.projectIds ?? []).map((id) => {
        const project = projects.find((item) => item.id === id)
        return { id, name: project?.name ?? id, code: project?.code ?? id }
      })
    }
    return projects.map((project) => ({ id: project.id, name: project.name, code: project.code }))
  }, [currentDefSpace, projects])

  useEffect(() => {
    if (spaceOptions.length === 0) return
    if (!spaceId || !spaceOptions.some((space) => space.id === spaceId)) {
      const first = spaceOptions[0]!
      setSpaceId(first.id)
      setSelectedProjectIds(first.projectIds ?? [])
    }
  }, [spaceOptions, spaceId])

  useEffect(() => {
    if (workerTargetKey && targets.some((target) => targetKeyOf(target) === workerTargetKey)) return
    const preferred = targets.find((target) => target.kind === 'agent') ?? targets[0]
    setWorkerTargetKey(preferred ? targetKeyOf(preferred) : '')
  }, [targets, workerTargetKey])

  useEffect(() => {
    if (defOwnerKey && targets.some((target) => targetKeyOf(target) === defOwnerKey)) return
    const preferred =
      targets.find((target) => target.kind === 'team') ??
      targets.find((target) => target.kind === 'agent') ??
      targets[0]
    setDefOwnerKey(preferred ? targetKeyOf(preferred) : '')
  }, [targets, defOwnerKey])

  const targetNameOf = (target?: P1TargetKey | null): string => {
    if (!target) return '—'
    const found = targets.find(
      (item) => item.kind === target.kind && item.id === target.id && item.version === target.version,
    )
    return found?.name ?? `${target.kind}:${target.id}`
  }

  const projectTextOf = (projectId?: string | null): string => {
    if (!projectId) return '未指定项目'
    const project = projects.find((item) => item.id === projectId)
    return project ? `${project.name} · ${project.code}` : projectId
  }

  const projectCodeOf = (projectId?: string | null): string => {
    if (!projectId) return '—'
    return projects.find((item) => item.id === projectId)?.code ?? projectId
  }

  const openRun = useCallback(
    async (
      runId: string,
      opts: { silent?: boolean; keepStep?: boolean; background?: boolean } = {},
    ) => {
      const { silent = false, keepStep = false, background = false } = opts
      setSelectedRunId(runId)
      if (!background) setRunLoading(true)
      if (!background && !keepStep) {
        setRun(null)
        setEvents([])
      }
      try {
        const [runData, eventData] = await Promise.all([
          getStudioWorkflowRun(runId),
          listStudioWorkflowRunEvents(runId, 0).catch(() => ({
            items: [] as P1WorkflowRunEvent[],
            nextAfter: 0,
          })),
        ])
        setRun(runData)
        setEvents(Array.isArray(eventData.items) ? eventData.items : [])
        const steps = Array.isArray(runData.steps) ? runData.steps : []
        setSelectedStepId((previous) => {
          if (keepStep && previous && steps.some((step) => step.stepId === previous)) return previous
          return (
            steps.find((step) =>
              ['waiting_decision', 'failed', 'waiting_reply'].includes(step.state),
            )?.stepId ??
            steps.find((step) => step.state === 'running')?.stepId ??
            steps[0]?.stepId ??
            null
          )
        })
        if (!silent) {
          setRunError('')
          setActionError('')
        }
        if (!background) {
          const title =
            runData.goal?.trim() ||
            (runData.workflowId ? `工作流 ${runData.workflowId}` : runData.runId)
          const entry: RecentRun = {
            runId,
            title: title.slice(0, 80),
            state: runData.state,
            at: Date.now(),
          }
          setRecentRuns((previous) => {
            const next = [entry, ...previous.filter((item) => item.runId !== runId)].slice(0, 12)
            writeRecentRuns(next)
            return next
          })
        }
      } catch (caught) {
        if (!silent) {
          const message = errorText(caught)
          setRunError(message)
          actions.showToast('读取运行失败', message, 'error')
        }
        if ((caught as { status?: number }).status === 404) {
          setRecentRuns((previous) => {
            const next = previous.filter((item) => item.runId !== runId)
            writeRecentRuns(next)
            return next
          })
          setSelectedRunId((previous) => (previous === runId ? null : previous))
          setRun((previous) => (previous?.runId === runId ? null : previous))
        }
      } finally {
        if (!background) setRunLoading(false)
      }
    },
    [actions],
  )

  const bootRecentRef = useRef(false)
  useEffect(() => {
    if (bootRecentRef.current) return
    bootRecentRef.current = true
    const first = recentRuns[0]
    if (first) void openRun(first.runId, { silent: true })
  }, [openRun, recentRuns])

  const currentRunState = run?.state
  useEffect(() => {
    if (!selectedRunId || !currentRunState || !ACTIVE_RUN_STATES.includes(currentRunState)) return
    const timer = window.setInterval(() => {
      void openRun(selectedRunId, { silent: true, keepStep: true, background: true })
    }, 2500)
    return () => window.clearInterval(timer)
  }, [selectedRunId, currentRunState, openRun])

  const selectedStep: P1WorkflowRunStep | null =
    run?.steps?.find((step) => step.stepId === selectedStepId) ?? run?.steps?.[0] ?? null
  const selectedAttempts = selectedStep?.attempts ?? []
  const selectedAttempt = selectedAttempts.length
    ? selectedAttempts[selectedAttempts.length - 1]!
    : null

  useEffect(() => {
    setNote('')
    setActionError('')
  }, [selectedStepId, selectedRunId])

  const selectSpace = (nextId: string) => {
    setSpaceId(nextId)
    const space = spaceOptions.find((item) => item.id === nextId)
    setSelectedProjectIds(space?.projectIds ?? [])
    setFormError('')
  }

  const togglePlanProject = (projectId: string, checked: boolean) => {
    setSelectedProjectIds((current) =>
      checked
        ? current.includes(projectId)
          ? current
          : [...current, projectId]
        : current.filter((id) => id !== projectId),
    )
  }

  async function submitPlan() {
    if (planBusy) return
    if (!workflowsEnabled) {
      setFormError('当前后端未开启编排能力。')
      return
    }
    const goalValue = goal.trim()
    if (!goalValue) {
      setFormError('请填写编排目标。')
      return
    }
    if (goalValue.length > 4000) {
      setFormError('编排目标最多 4000 个字符。')
      return
    }
    const space = spaceOptions.find((item) => item.id === spaceId)
    if (!space) {
      setFormError('请选择可用的协作空间。')
      return
    }
    if (planProjectOptions.length === 0) {
      setFormError('当前空间没有关联项目，无法创建编排计划。')
      return
    }
    if (scopeMode === 'selected' && selectedProjectIds.length === 0) {
      setFormError('项目范围为「指定项目」时，至少勾选一个项目。')
      return
    }
    if (planExecute && !conversationId) {
      setFormError('真实执行需要先打开或新建一个会话，并确保会话已关联所选项目。')
      return
    }
    let workers: P1WorkflowPlanBody['workers'] = { mode: workersMode }
    if (workersMode === 'target') {
      const target = targets.find((item) => targetKeyOf(item) === workerTargetKey)
      if (!target) {
        setFormError('请选择执行者。')
        return
      }
      workers = {
        mode: 'target',
        target: { kind: target.kind, id: target.id, version: target.version },
      }
    }
    const scope: P1WorkflowScope =
      scopeMode === 'selected'
        ? { mode: scopeMode, projectIds: selectedProjectIds }
        : scopeMode === 'conversation'
          ? { mode: scopeMode, projectIds: selectedProjectIds }
          : { mode: scopeMode }
    const body: P1WorkflowPlanBody = {
      goal: goalValue,
      spaceId: space.id,
      ...(conversationId ? { conversationId } : {}),
      scope,
      workers,
      approval,
      execute: planExecute,
    }
    setPlanBusy('plan')
    setFormError('')
    try {
      const result = await createStudioWorkflowPlan(body, planKeys.keyFor(JSON.stringify(body)))
      planKeys.reset()
      const resultView = result as P1WorkflowPlanResult & {
        preview?: boolean
        dispatched?: boolean
      }
      if (planExecute) {
        const failed = result.state === 'failed'
        actions.showToast(
          failed ? '运行已创建但未能派发' : '已创建并派发真实运行',
          `${result.runId} · ${runStateLabel(result.state)} · 修订 ${result.revision}${
            resultView.dispatched ? ' · 已派发' : ' · 未派发'
          }`,
          failed ? 'warn' : 'ok',
        )
      } else {
        actions.showToast(
          '已生成规则预演计划（未执行）',
          `${result.runId} · ${runStateLabel(result.state)} · 修订 ${result.revision}`,
          'ok',
        )
      }
      setTab('runs')
      await openRun(result.runId)
    } catch (caught) {
      const message = errorText(caught)
      setFormError(message)
      actions.showToast('创建编排失败', message, 'error')
    } finally {
      setPlanBusy('')
    }
  }

  async function applyAction(kind: RunActionKind) {
    if (!run || actionBusy || actionInFlightRef.current) return
    const body: P1WorkflowRunActionBody = { revision: run.revision, action: kind }
    const noteText = note.trim()
    if (kind === 'message' || kind === 'retry' || kind === 'approve' || kind === 'reject') {
      if (!selectedStep) {
        setActionError('请先选择一个步骤。')
        return
      }
      const attempt = selectedAttempt
      if (!attempt) {
        setActionError('该步骤尚无尝试记录，暂时不能执行此操作。')
        return
      }
      body.stepId = selectedStep.stepId
      body.attemptId = attempt.attemptId
      if (kind === 'message') {
        if (!noteText) {
          setActionError('请填写要发送的消息。')
          return
        }
        body.message = noteText
      } else if (kind === 'retry') {
        if (noteText) body.message = noteText
      } else if (noteText) {
        body.reason = noteText
      }
    }
    actionInFlightRef.current = true
    setActionBusy(kind)
    setActionError('')
    try {
      const result = await applyStudioWorkflowRunAction(
        run.runId,
        body,
        actionKeys.keyFor(JSON.stringify([run.runId, body])),
      )
      actionKeys.reset()
      actions.showToast(
        '已提交操作',
        `${ACTION_LABELS[kind] ?? kind} · ${runStateLabel(result.state)} · 修订 ${result.revision}`,
        'ok',
      )
      setNote('')
      await openRun(run.runId, { keepStep: true, silent: true })
    } catch (caught) {
      const message = errorText(caught)
      if (isConflictError(caught)) {
        actionKeys.reset()
        await openRun(run.runId, { keepStep: true, silent: true })
        const hint = '运行状态已变化，已刷新到最新状态；请核对当前步骤与尝试记录后再重试。'
        setActionError(`${hint}（${message}）`)
        actions.showToast('状态已刷新', `${hint} ${message}`, 'warn')
      } else {
        setActionError(message)
        actions.showToast('操作失败', message, 'error')
        void openRun(run.runId, { keepStep: true, silent: true, background: true })
      }
    } finally {
      actionInFlightRef.current = false
      setActionBusy('')
    }
  }

  const commitDefSteps = (next: DefStepDraft[]) => {
    setDefSteps(next)
    setDefStepsText(draftStepsJson(next, targets))
    setDefJsonDirty(false)
  }

  const updateDefStep = (index: number, patch: Partial<DefStepDraft>) => {
    commitDefSteps(
      defSteps.map((step, stepIndex) =>
        stepIndex === index ? { ...step, ...patch } : step,
      ),
    )
  }

  const changeDefStepId = (index: number, nextId: string) => {
    const previousId = defSteps[index]?.id ?? ''
    commitDefSteps(
      defSteps.map((step, stepIndex) => {
        if (stepIndex === index) return { ...step, id: nextId }
        if (!previousId) return step
        return {
          ...step,
          dependsOn: step.dependsOn.map((dep) => (dep === previousId ? nextId : dep)),
        }
      }),
    )
  }

  const toggleDefDependency = (index: number, dependencyId: string, checked: boolean) => {
    const current = defSteps[index]
    if (!current) return
    const dependsOn = checked
      ? current.dependsOn.includes(dependencyId)
        ? current.dependsOn
        : [...current.dependsOn, dependencyId]
      : current.dependsOn.filter((dep) => dep !== dependencyId)
    updateDefStep(index, { dependsOn })
  }

  const addDefStep = () => {
    const owner =
      targets.find((target) => targetKeyOf(target) === defOwnerKey) ??
      targets.find((target) => target.kind === 'agent') ??
      targets[0] ??
      null
    const projectId =
      defProjectIds.find((id) => defProjectOptions.some((project) => project.id === id)) ??
      defProjectOptions[0]?.id ??
      ''
    const used = new Set(defSteps.map((step) => step.id.trim()))
    let counter = defSteps.length + 1
    let nextId = `STEP${counter}`
    while (used.has(nextId)) {
      counter += 1
      nextId = `STEP${counter}`
    }
    commitDefSteps([
      ...defSteps,
      {
        id: nextId,
        title: '',
        ownerKey: owner ? targetKeyOf(owner) : '',
        projectId,
        output: '',
        dependsOn: [],
        gate: false,
      },
    ])
  }

  const removeDefStep = (index: number) => {
    if (defSteps.length <= 1) return
    const removedId = defSteps[index]?.id ?? ''
    commitDefSteps(
      defSteps
        .filter((_, stepIndex) => stepIndex !== index)
        .map((step) => ({
          ...step,
          dependsOn: step.dependsOn.filter((dep) => dep !== removedId),
        })),
    )
  }

  const defaultStepsFor = (ownerKey: string, projectId: string): DefStepDraft[] => {
    const owner = targetFromKey(ownerKey, targets)
    return stepsToDrafts(defaultSteps(owner, projectId))
  }

  const openDefCreate = () => {
    if (showDefForm) {
      setShowDefForm(false)
      setDefJsonDirty(false)
      return
    }
    const owner =
      targets.find((target) => targetKeyOf(target) === defOwnerKey) ??
      targets.find((target) => target.kind === 'team') ??
      targets.find((target) => target.kind === 'agent') ??
      targets[0] ??
      null
    const ownerKey = owner ? targetKeyOf(owner) : ''
    const firstProject = projects[0]?.id ?? ''
    const drafts = defaultStepsFor(ownerKey, firstProject)
    setDefName('')
    setDefOwnerKey(ownerKey)
    setDefSpaceId('')
    setDefProjectIds([])
    setDefGoal('')
    setDefFormError('')
    setDefAdvancedOpen(false)
    setDefJsonDirty(false)
    setDefSteps(drafts)
    setDefStepsText(draftStepsJson(drafts, targets))
    setShowDefForm(true)
  }

  const resetDefTemplate = () => {
    const projectId =
      defProjectIds.find((id) => defProjectOptions.some((project) => project.id === id)) ??
      defProjectOptions[0]?.id ??
      ''
    commitDefSteps(defaultStepsFor(defOwnerKey, projectId))
  }

  const applyDefJsonToForm = () => {
    let parsed: unknown
    try {
      parsed = JSON.parse(defStepsText)
    } catch (caught) {
      setDefFormError(
        `步骤 JSON 解析失败：${caught instanceof Error ? caught.message : String(caught)}`,
      )
      return
    }
    if (!Array.isArray(parsed) || parsed.length === 0) {
      setDefFormError('步骤 JSON 必须是非空数组。')
      return
    }
    const drafts: DefStepDraft[] = []
    for (const [index, item] of parsed.entries()) {
      if (!item || typeof item !== 'object') {
        setDefFormError(`第 ${index + 1} 项不是有效的步骤对象。`)
        return
      }
      const step = item as Partial<P1WorkflowStepDef>
      const owner =
        step.owner && typeof step.owner === 'object'
          ? {
              kind: String(step.owner.kind ?? ''),
              id: String(step.owner.id ?? ''),
              version: Number(step.owner.version),
            }
          : null
      if (!owner || !owner.kind || !owner.id || !Number.isFinite(owner.version)) {
        setDefFormError(`第 ${index + 1} 个步骤缺少有效的 owner（kind、id、version）。`)
        return
      }
      drafts.push({
        id: typeof step.id === 'string' ? step.id : '',
        title: typeof step.title === 'string' ? step.title : '',
        ownerKey: p1KeyOfTarget(owner),
        projectId: typeof step.projectId === 'string' ? step.projectId : '',
        output: typeof step.output === 'string' ? step.output : '',
        dependsOn: Array.isArray(step.dependsOn)
          ? step.dependsOn.filter((dep): dep is string => typeof dep === 'string')
          : [],
        gate: Boolean(step.gate),
      })
    }
    setDefSteps(drafts)
    setDefJsonDirty(false)
    setDefFormError('')
  }

  async function submitDefinition(event: FormEvent<HTMLFormElement>) {
    event.preventDefault()
    if (defBusy) return
    const nameValue = defName.trim()
    if (!nameValue) {
      setDefFormError('请填写工作流名称。')
      return
    }
    const ownerTarget = targets.find((target) => targetKeyOf(target) === defOwnerKey)
    if (!ownerTarget) {
      setDefFormError('请选择编排负责人。')
      return
    }
    let steps: P1WorkflowStepDef[]
    if (defJsonDirty) {
      let parsedSteps: unknown
      try {
        parsedSteps = JSON.parse(defStepsText)
      } catch (caught) {
        setDefFormError(
          `步骤 JSON 解析失败：${caught instanceof Error ? caught.message : String(caught)}`,
        )
        return
      }
      if (!Array.isArray(parsedSteps) || parsedSteps.length === 0) {
        setDefFormError('steps 必须是非空 JSON 数组。')
        return
      }
      steps = parsedSteps as P1WorkflowStepDef[]
      for (const [index, step] of steps.entries()) {
        if (
          !step ||
          typeof step !== 'object' ||
          typeof step.id !== 'string' ||
          !step.id.trim() ||
          typeof step.title !== 'string' ||
          !step.title.trim() ||
          typeof step.projectId !== 'string' ||
          !step.projectId.trim() ||
          typeof step.output !== 'string' ||
          !step.output.trim() ||
          !step.owner ||
          typeof step.owner !== 'object' ||
          typeof step.owner.kind !== 'string' ||
          typeof step.owner.id !== 'string' ||
          typeof step.owner.version !== 'number'
        ) {
          setDefFormError(
            `第 ${index + 1} 个步骤缺少必填字段（id、title、owner、projectId、output）。`,
          )
          return
        }
      }
    } else {
      if (defSteps.length === 0) {
        setDefFormError('至少添加一个步骤。')
        return
      }
      const ids = new Set<string>()
      for (const [index, step] of defSteps.entries()) {
        const id = step.id.trim()
        const title = step.title.trim()
        const output = step.output.trim()
        const projectId = step.projectId.trim()
        const owner = targetFromKey(step.ownerKey, targets)
        if (!id) {
          setDefFormError(`第 ${index + 1} 个步骤需要填写步骤 ID。`)
          return
        }
        if (ids.has(id)) {
          setDefFormError(`步骤 ID「${id}」重复，请保持每个步骤 ID 唯一。`)
          return
        }
        ids.add(id)
        if (!title) {
          setDefFormError(`第 ${index + 1} 个步骤需要填写任务名称。`)
          return
        }
        if (!owner) {
          setDefFormError(`第 ${index + 1} 个步骤需要选择负责人。`)
          return
        }
        if (!projectId) {
          setDefFormError(`第 ${index + 1} 个步骤需要选择项目。`)
          return
        }
        if (!output) {
          setDefFormError(`第 ${index + 1} 个步骤需要填写${step.gate ? '通过条件' : '预期输出'}。`)
          return
        }
      }
      for (const [index, step] of defSteps.entries()) {
        for (const dep of step.dependsOn) {
          if (dep === step.id.trim()) {
            setDefFormError(`第 ${index + 1} 个步骤不能依赖自身。`)
            return
          }
          if (!ids.has(dep)) {
            setDefFormError(`第 ${index + 1} 个步骤依赖了不存在的步骤「${dep}」。`)
            return
          }
        }
      }
      steps = defSteps.map((step) => draftToStepDef(step, targets))
    }
    const space = spaceOptions.find((item) => item.id === defSpaceId)
    const projectIds = defProjectIds.filter(
      (id) => !space || (space.projectIds ?? []).includes(id),
    )
    const payload: P1CreateWorkflowBody = {
      name: nameValue,
      owner: { kind: ownerTarget.kind, id: ownerTarget.id, version: ownerTarget.version },
      spaceId: space ? space.id : null,
      projectIds,
      goal: defGoal.trim() || null,
      steps,
    }
    setDefBusy('create')
    setDefFormError('')
    try {
      const result = await createStudioWorkflow(
        payload,
        defKeys.keyFor(JSON.stringify(payload)),
      )
      defKeys.reset()
      actions.showToast(
        '工作流定义已创建',
        `${result.item.name} · ${result.item.steps.length} 步 · v${result.item.version}`,
        'ok',
      )
      setShowDefForm(false)
      setSelectedDefId(result.item.id)
      await loadDefinitions(true)
    } catch (caught) {
      const message = errorText(caught)
      setDefFormError(message)
      actions.showToast('创建定义失败', message, 'error')
    } finally {
      setDefBusy('')
    }
  }

  async function runDefinition(definition: P1WorkflowDefinition) {
    if (defBusy) return
    if (!conversationId) {
      actions.showToast('需要活动会话', '请先打开或新建一个会话，再运行手动工作流。', 'warn')
      return
    }
    setDefBusy(`run:${definition.id}`)
    try {
      const body = { expectedVersion: definition.version, conversationId }
      const result = await createStudioWorkflowRun(
        definition.id,
        body,
        defKeys.keyFor(JSON.stringify([definition.id, body])),
      )
      defKeys.reset()
      const failed = result.state === 'failed'
      actions.showToast(
        failed ? '工作流已创建但未能派发' : '已提交手动工作流',
        `${result.runId} · ${runStateLabel(result.state)} · 修订 ${result.revision}`,
        failed ? 'warn' : 'ok',
      )
      setTab('runs')
      await openRun(result.runId)
    } catch (caught) {
      const message = errorText(caught)
      actions.showToast('运行失败', message, 'error')
      if ((caught as { status?: number }).status === 409) void loadDefinitions(true)
    } finally {
      setDefBusy('')
    }
  }

  const previewDefinition =
    definitions.find((definition) => definition.id === selectedDefId) ?? definitions[0] ?? null

  const steps = run?.steps ?? []
  const selectedStepIdResolved = selectedStep?.stepId ?? null
  const selectedStepState = selectedStep?.state ?? ''
  const isGateStep = !!selectedStep?.gate
  const runPreview =
    !!run &&
    (run.state === 'previewed' ||
      (run as P1WorkflowRun & { preview?: boolean }).preview === true)
  const runPreviewReason =
    run && typeof (run as P1WorkflowRun & { previewReason?: unknown }).previewReason === 'string'
      ? String((run as P1WorkflowRun & { previewReason?: unknown }).previewReason)
      : ''

  const importPreviewToManualEditor = () => {
    if (!run || !runPreview) return
    const previewSteps = Array.isArray(run.steps) ? run.steps : []
    if (previewSteps.length === 0) {
      actions.showToast('无法导入预演计划', '当前预演计划没有步骤。', 'warn')
      return
    }
    const runRecord = run as P1WorkflowRun & {
      scope?: { projectIds?: unknown }
      workers?: { target?: P1TargetKey; workerId?: string }
    }
    const resolveOwnerKey = (step: P1WorkflowRunStep): string => {
      if (step.owner) return p1KeyOfTarget(step.owner)
      if (runRecord.workers?.target) return p1KeyOfTarget(runRecord.workers.target)
      const workerId = step.workerId ?? runRecord.workers?.workerId
      const matched = workerId ? targets.find((target) => target.id === workerId) : undefined
      if (matched) return targetKeyOf(matched)
      const fallback =
        targets.find((target) => targetKeyOf(target) === defOwnerKey) ??
        targets.find((target) => target.kind === 'agent') ??
        targets[0]
      return fallback ? targetKeyOf(fallback) : ''
    }
    const spaceIdFromRun =
      run.spaceId && spaceOptions.some((space) => space.id === run.spaceId) ? run.spaceId : ''
    const spaceForRun = spaceOptions.find((space) => space.id === spaceIdFromRun)
    const allowedProjectIds = spaceForRun ? new Set(spaceForRun.projectIds ?? []) : null
    const previewScopeProjectIds = Array.isArray(runRecord.scope?.projectIds)
      ? runRecord.scope.projectIds.filter(
          (id): id is string => typeof id === 'string' && id.length > 0,
        )
      : []
    const stepProjectIds = previewSteps
      .map((step) => step.projectId ?? '')
      .filter((id) => id.length > 0)
    const projectIds = Array.from(new Set([...previewScopeProjectIds, ...stepProjectIds]))
      .filter((id) => !allowedProjectIds || allowedProjectIds.has(id))
      .filter((id) => projects.length === 0 || projects.some((project) => project.id === id))
    const drafts: DefStepDraft[] = previewSteps.map((step, index) => {
      const title = (step.title ?? '').trim() || step.stepId || `步骤 ${index + 1}`
      const gate = Boolean(step.gate)
      const stepProjectId =
        step.projectId && (!allowedProjectIds || allowedProjectIds.has(step.projectId))
          ? step.projectId
          : (projectIds[0] ?? step.projectId ?? '')
      return {
        id: step.stepId || `STEP${index + 1}`,
        title,
        ownerKey: resolveOwnerKey(step),
        projectId: stepProjectId,
        output: (gate ? `通过条件：人工确认「${title}」后继续` : `交付：${title}`).slice(0, 500),
        dependsOn: [...(step.dependsOn ?? [])],
        gate,
      }
    })
    const goalText = (run.goal ?? '').trim()
    setDefName((goalText || `规则预演 ${run.runId}`).slice(0, 200))
    setDefOwnerKey(drafts.find((step) => step.ownerKey)?.ownerKey ?? defOwnerKey)
    setDefSpaceId(spaceIdFromRun)
    setDefProjectIds(projectIds)
    setDefGoal(goalText)
    setDefSteps(drafts)
    setDefStepsText(draftStepsJson(drafts, targets))
    setDefJsonDirty(false)
    setDefAdvancedOpen(false)
    setDefFormError('')
    setSelectedDefId(null)
    setShowDefForm(true)
    setTab('definitions')
    actions.showToast(
      '已导入手动工作流编辑器',
      '请核对目标、项目、负责人和步骤，点击「创建定义」保存后，再在已打开会话中运行并走真实审批流程。',
      'ok',
    )
  }

  const runTerminal = run ? runPreview || TERMINAL_RUN_STATES.has(run.state) : false
  const canDecide =
    !!run &&
    !runPreview &&
    !!selectedStep &&
    isGateStep &&
    selectedStepState === 'waiting_decision' &&
    !!selectedAttempt &&
    run.state !== 'paused' &&
    !runTerminal
  const canMessage =
    !!run &&
    !runPreview &&
    !!selectedStep &&
    !isGateStep &&
    (selectedStepState === 'running' || selectedStepState === 'waiting_reply') &&
    !!selectedAttempt &&
    run.state !== 'paused' &&
    !runTerminal
  const canRetry =
    !!run &&
    !runPreview &&
    !!selectedStep &&
    selectedStepState === 'failed' &&
    !!selectedAttempt &&
    run.state !== 'paused' &&
    run.state !== 'planned' &&
    (!runTerminal || run.state === 'failed')
  const pausedHint =
    !!run &&
    run.state === 'paused' &&
    (selectedStepState === 'waiting_decision' ||
      selectedStepState === 'failed' ||
      selectedStepState === 'running' ||
      selectedStepState === 'waiting_reply')
  const showNoteBox = canDecide || canMessage || canRetry

  const doneCount = steps.filter((step) => step.state === 'completed').length
  const progressPercent = steps.length ? Math.round((doneCount / steps.length) * 100) : 0

  const diagramItems: DiagramItem[] = steps.map((step) => ({
    id: step.stepId,
    title: step.title || step.stepId,
    subtitle: `${step.owner ? targetNameOf(step.owner) : step.workerId || '执行者'} · ${projectCodeOf(step.projectId)}${step.gate ? ' · 决策门' : ''}`,
    stateLabel: stepStateLabel(step.state),
    done: step.state === 'completed',
    live: step.state === 'running' || step.state === 'waiting_reply',
    gate: !!step.gate,
  }))

  const sortedEvents = events.toSorted((a, b) => a.seq - b.seq)
  const liveMode = !!run && !run.workflowId && !runPreview
  const runningCount = steps.filter(
    (step) => step.state === 'running' || step.state === 'waiting_reply',
  ).length
  const attentionStates = new Set(['paused', 'waiting_decision', 'waiting_reply', 'failed'])
  const attentionRuns = recentRuns.filter((item) => attentionStates.has(item.state))
  const progressRuns = recentRuns.filter((item) => !attentionStates.has(item.state))
  const viewKey =
    tab === 'runs'
      ? `runs-${selectedRunId ?? 'none'}`
      : `defs-${selectedDefId ?? 'none'}-${showDefForm ? 'form' : 'list'}`

  const eventsList = (
    <div className={liveMode ? 'af-events' : 'af-events page-events'} role="log" aria-label="编排执行流">
      {sortedEvents.length === 0 ? (
        <small className="muted">暂无事件记录</small>
      ) : (
        sortedEvents.map((event) => (
          <div className="af-event" data-kind={eventTone(event.kind)} key={event.seq}>
            <div className="dt-head">
              <b>{EVENT_LABELS[event.kind] ?? event.kind}</b>
              {event.stepId ? (
                <button type="button" onClick={() => setSelectedStepId(event.stepId!)}>
                  {event.stepId}
                </button>
              ) : null}
              <span className="dt-grow" />
              <time>{formatClock(event.time)}</time>
            </div>
            <div className="af-body">{event.text}</div>
          </div>
        ))
      )}
    </div>
  )

  const workRail = (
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
          aria-current={tab === 'runs' ? 'true' : undefined}
          onClick={() => setTab('runs')}
        >
          <Workflow size={18} />
          <span>编排</span>
        </button>
        <button type="button" title="自动化" onClick={() => actions.openPage('automations')}>
          <Clock size={18} />
          <span>自动化</span>
        </button>
      </div>
      <div className="work-feed">
        {attentionRuns.length > 0 ? (
          <>
            <h3>待处理</h3>
            {attentionRuns.map((item) => (
              <button
                type="button"
                key={item.runId}
                title={item.title}
                aria-current={item.runId === selectedRunId ? 'true' : undefined}
                onClick={() => {
                  setTab('runs')
                  void openRun(item.runId)
                }}
              >
                <Workflow size={15} />
                <span className="flex stack">
                  <b className="ellipsis">{item.title}</b>
                  <small className="ellipsis">
                    {runStateLabel(item.state)} · {item.runId}
                  </small>
                </span>
                <small className="warn">{runStateLabel(item.state)}</small>
              </button>
            ))}
          </>
        ) : null}
        {progressRuns.length > 0 ? (
          <>
            <h3>工作进展</h3>
            {progressRuns.map((item) => (
              <button
                type="button"
                key={item.runId}
                title={item.title}
                aria-current={item.runId === selectedRunId ? 'true' : undefined}
                onClick={() => {
                  setTab('runs')
                  void openRun(item.runId)
                }}
              >
                <Workflow size={15} />
                <span className="flex stack">
                  <b className="ellipsis">{item.title}</b>
                  <small className="ellipsis">
                    {runStateLabel(item.state)} · {item.runId}
                  </small>
                </span>
              </button>
            ))}
          </>
        ) : null}
        {definitions.length > 0 ? (
          <>
            <h3>工作流定义</h3>
            {definitions.slice(0, 8).map((definition) => (
              <button
                type="button"
                key={definition.id}
                title={definition.name}
                aria-current={
                  tab === 'definitions' && previewDefinition?.id === definition.id
                    ? 'true'
                    : undefined
                }
                onClick={() => {
                  setTab('definitions')
                  setSelectedDefId(definition.id)
                  setShowDefForm(false)
                }}
              >
                <ListTree size={15} />
                <span className="flex stack">
                  <b className="ellipsis">{definition.name}</b>
                  <small className="ellipsis">
                    {definition.steps.length} 步 · v{definition.version}
                  </small>
                </span>
              </button>
            ))}
          </>
        ) : null}
        {recentRuns.length === 0 && definitions.length === 0 ? <h3>暂无运行或定义</h3> : null}
      </div>
      <button type="button" title="打开设置" onClick={() => actions.openSettings('look')}>
        <Settings size={17} />
        <span>设置</span>
      </button>
    </nav>
  )

  return (
    <PageDialog className="preferences work-area" title="编排">
      <div className="modal-body">
        <div className="prefs-shell">
          {workRail}
          <div className="prefs-main">
            <div id="prefContent" data-page="orchestration">
              <div className="dt-pref page-orch page-reveal" data-dt-pref="orchestration" key={viewKey}>
                <div className="af-compose">
                  <div className="dt-wrap af-top">
                    <Sparkles size={19} />
                    <strong>目标驱动编排</strong>
                    <small className="dt-grow">
                      {planExecute
                        ? `真实执行：通过受控任务调度器派发并遵守审批门 · ${
                            conversationId ? '绑定当前会话' : '需要先打开会话'
                          }`
                        : `预演：只生成计划，不派发、不执行 · ${
                            conversationId ? '绑定到当前会话' : '未打开会话时由后端新建空会话'
                          }`}
                    </small>
                    {PLAN_SAMPLES.map(([label, text]) => (
                      <button
                        type="button"
                        key={label}
                        className="af-sample"
                        onClick={() => {
                          setGoal(text)
                          setFormError('')
                        }}
                      >
                        {label}
                      </button>
                    ))}
                  </div>
                  <div className="af-editor">
                    <textarea
                      name="afGoal"
                      rows={2}
                      value={goal}
                      onChange={(event) => {
                        setGoal(event.target.value)
                        if (formError) setFormError('')
                      }}
                      aria-label="编排目标"
                      placeholder="描述目标、交付物和约束，Matrix 会拆分任务、选择项目和执行者。"
                      maxLength={4000}
                    />
                    <div className="dt-wrap af-tools">
                      <label className="af-space">
                        <Boxes size={15} />
                        <select
                          aria-label="协作空间"
                          value={spaceId}
                          onChange={(event) => selectSpace(event.target.value)}
                        >
                          {spaceOptions.length === 0 ? (
                            <option value="">没有可用空间</option>
                          ) : null}
                          {spaceOptions.map((space) => (
                            <option key={space.id} value={space.id}>
                              {space.name || space.id}
                            </option>
                          ))}
                        </select>
                      </label>
                      <label className="af-repo">
                        <FolderGit2 size={15} />
                        <select
                          aria-label="项目范围"
                          value={scopeMode}
                          onChange={(event) =>
                            setScopeMode(event.target.value as P1WorkflowScope['mode'])
                          }
                        >
                          <option value="all">全部项目</option>
                          <option value="selected">指定项目</option>
                          <option value="auto">自动选择</option>
                        </select>
                      </label>
                      <label className="af-team">
                        <Users size={15} />
                        <select
                          aria-label="执行者"
                          value={workersMode}
                          onChange={(event) =>
                            setWorkersMode(
                              event.target.value as P1WorkflowPlanBody['workers']['mode'],
                            )
                          }
                        >
                          <option value="auto">自动分工</option>
                          <option value="agent">仅 Agent</option>
                          <option value="bot">仅 Bot</option>
                          <option value="target">指定执行者</option>
                        </select>
                      </label>
                      {workersMode === 'target' ? (
                        <label className="af-team">
                          <Users size={15} />
                          <select
                            aria-label="指定执行者"
                            value={workerTargetKey}
                            onChange={(event) => setWorkerTargetKey(event.target.value)}
                          >
                            {targets.length === 0 ? <option value="">没有可用目标</option> : null}
                            {targets.map((target) => (
                              <option key={targetKeyOf(target)} value={targetKeyOf(target)}>
                                {target.name} · {target.kind}
                              </option>
                            ))}
                          </select>
                        </label>
                      ) : null}
                      <label className="af-gate">
                        <Shield size={15} />
                        <select
                          aria-label="审批方式"
                          value={approval}
                          onChange={(event) =>
                            setApproval(event.target.value as P1WorkflowPlanBody['approval'])
                          }
                        >
                          <option value="auto">按目标审批</option>
                          <option value="before_summary">汇总前审批</option>
                          <option value="none">全程自动</option>
                        </select>
                      </label>
                      <label className="af-gate">
                        <Play size={15} />
                        <select
                          aria-label="执行方式"
                          value={planExecute ? 'execute' : 'preview'}
                          onChange={(event) => {
                            setPlanExecute(event.target.value === 'execute')
                            if (formError) setFormError('')
                          }}
                        >
                          <option value="preview">预演计划（不执行）</option>
                          <option value="execute">真实执行（受控调度器）</option>
                        </select>
                      </label>
                      <button
                        type="button"
                        className="btn primary"
                        data-dt="planFlow"
                        disabled={
                          !goal.trim() ||
                          spaceOptions.length === 0 ||
                          !planProjectsAvailable ||
                          !!planBusy ||
                          !workflowsEnabled ||
                          (planExecute && !conversationId)
                        }
                        title={
                          planExecute && !conversationId
                            ? '真实执行需要先打开或新建会话，并在会话中关联所选项目'
                            : planExecute
                              ? '创建真实工作流运行并提交受控任务调度器（不会自动放权）'
                              : '生成规则预演计划，不派发也不执行'
                        }
                        onClick={() => void submitPlan()}
                      >
                        {planBusy === 'plan' ? (
                          <Loader2 className="page-spin" size={14} />
                        ) : (
                          <Play size={14} />
                        )}
                        {planExecute ? '创建并派发真实运行' : '生成规则预演计划（不执行）'}
                      </button>
                    </div>
                    {planExecute && !conversationId ? (
                      <div className="af-notice" role="status">
                        真实执行需要先打开或新建一个会话，并确保会话已关联所选项目；受控调度器不会自动扩展项目范围。
                      </div>
                    ) : null}
                    <small
                      className="page-inline-note"
                      title="真实执行需要已打开且关联所选项目的会话，审批门仍需人工批准；不会自动放权或扩展项目范围。"
                    >
                      预演只生成步骤与依赖，不派发、不执行；真实执行需要已关联项目的会话，审批门仍需人工批准。
                    </small>
                    {scopeMode === 'selected' ? (
                      <div className="page-project-picker">
                        <span>指定项目：</span>
                        {planProjectOptions.length === 0 ? (
                          <span className="warn">该空间没有可用项目</span>
                        ) : (
                          planProjectOptions.map((project) => (
                            <label className="cat-check" key={project.id}>
                              <input
                                type="checkbox"
                                checked={selectedProjectIds.includes(project.id)}
                                onChange={(event) =>
                                  togglePlanProject(project.id, event.target.checked)
                                }
                              />
                              {project.name} <small>{project.code}</small>
                            </label>
                          ))
                        )}
                      </div>
                    ) : null}
                  </div>
                  {!workflowsEnabled ? (
                    <div className="af-notice" role="status">
                      当前后端未开启编排能力（capabilities.workflows=false）。
                    </div>
                  ) : null}
                  {spaceOptions.length === 0 ? (
                    <div className="af-notice" role="status">
                      {spacesError
                        ? `读取空间失败：${spacesError}。`
                        : '还没有可用的协作空间（旧版 /spaces）。'}
                      <button
                        type="button"
                        className="link"
                        onClick={() => actions.openPage('spaces')}
                      >
                        管理空间
                      </button>
                    </div>
                  ) : null}
                  {spaceOptions.length > 0 && currentSpace && !planProjectsAvailable ? (
                    <div className="af-notice" role="status">
                      当前空间没有关联项目，无法创建编排计划。请先为空间关联项目，或切换到其他空间。
                    </div>
                  ) : null}
                  {formError ? (
                    <p className="page-notice page-notice--error" role="alert">
                      {formError}
                    </p>
                  ) : null}
                </div>

                <div className="af-pane">
                  <div className="dt-head dt-wrap dt-menu">
                    <span className="af-type">
                      {tab === 'runs' ? '目标驱动运行（预演 / 真实执行）' : '实际执行 · 手动工作流'}
                    </span>
                    <div className="page-tabs" role="tablist" aria-label="编排视图">
                      <button
                        type="button"
                        role="tab"
                        aria-selected={tab === 'runs'}
                        aria-pressed={tab === 'runs'}
                        onClick={() => setTab('runs')}
                      >
                        <Workflow size={14} />
                        运行记录
                      </button>
                      <button
                        type="button"
                        role="tab"
                        aria-selected={tab === 'definitions'}
                        aria-pressed={tab === 'definitions'}
                        onClick={() => setTab('definitions')}
                      >
                        <ListTree size={14} />
                        手动工作流（实际执行） · {definitions.length}
                      </button>
                    </div>
                    <span className="dt-grow" />
                    {tab === 'runs' ? (
                      <>
                        <select
                          className="dt-grow page-run-select"
                          aria-label="选择最近运行"
                          value={selectedRunId ?? ''}
                          onChange={(event) => {
                            const nextId = event.target.value
                            if (nextId) void openRun(nextId)
                          }}
                        >
                          <option value="">
                            {recentRuns.length > 0 ? '选择最近运行…' : '暂无运行'}
                          </option>
                          {recentRuns.map((item) => (
                            <option key={item.runId} value={item.runId}>
                              {item.title.slice(0, 28)} · {runStateLabel(item.state)}
                            </option>
                          ))}
                        </select>
                        {selectedRunId ? (
                          <button
                            type="button"
                            className="icon"
                            aria-label="刷新运行"
                            title="刷新运行"
                            onClick={() => void openRun(selectedRunId, { keepStep: true })}
                            disabled={runLoading}
                          >
                            <RefreshCw
                              size={15}
                              className={runLoading ? 'page-spin' : undefined}
                            />
                          </button>
                        ) : null}
                      </>
                    ) : (
                      <button type="button" className="btn primary af-new" onClick={openDefCreate}>
                        <Plus size={14} />
                        {showDefForm ? '收起表单' : '新建定义'}
                      </button>
                    )}
                  </div>

                  {tab === 'runs' ? (
                    <>
                      {runLoading && !run ? <LoadingLine label="读取工作流运行…" /> : null}
                      {runError ? (
                        <div className="page-empty">
                          <Workflow size={24} />
                          <b>无法读取运行</b>
                          <span>{runError}</span>
                          {selectedRunId ? (
                            <button
                              type="button"
                              className="btn"
                              onClick={() => void openRun(selectedRunId)}
                            >
                              <RefreshCw size={14} />
                              重试
                            </button>
                          ) : null}
                        </div>
                      ) : null}
                      {!run && !runLoading && !runError ? (
                        <div className="dt-blank">
                          <Workflow size={24} />
                          <span>
                            还没有选中的运行。填写上方目标后选择「生成规则预演计划（不执行）」或「创建并派发真实运行」，或从右侧选择最近运行。
                          </span>
                        </div>
                      ) : null}

                      {run ? (
                        <>
                          {run.goal ? (
                            <div className="af-goal">
                              <Sparkles size={16} />
                              <span className="dt-grow">{run.goal}</span>
                            </div>
                          ) : null}
                          <div
                            className="dt-runbar dt-wrap"
                            style={
                              {
                                '--af-pct': `${progressPercent}%`,
                                '--af-scale': String(Math.max(0, Math.min(1, progressPercent / 100))),
                              } as CSSProperties
                            }
                          >
                            <div className="dt-stack dt-grow">
                              <b data-dt-state={runStateLabel(run.state)}>
                                {runStateLabel(run.state)} · {doneCount}/{steps.length}
                              </b>
                              <small>
                                {run.runId}
                                {run.workflowId
                                  ? ` · 定义 ${run.workflowId} v${run.definitionVersion ?? '—'}`
                                  : ''}
                                {run.spaceId ? ` · 空间 ${run.spaceId}` : ''}
                                {run.approval ? ` · 审批 ${approvalLabel(run.approval)}` : ''}
                                {run.execute === false
                                  ? runPreview
                                    ? ' · 规则规划预演（未执行、未派发）'
                                    : ' · 仅计划'
                                  : !run.workflowId && run.execute === true
                                    ? ' · 目标驱动真实执行（受控调度器）'
                                    : ''}
                              </small>
                            </div>
                            <div className="dt-head dt-wrap">
                              {runPreview ? (
                                <button
                                  type="button"
                                  className="btn primary"
                                  onClick={importPreviewToManualEditor}
                                  title="将当前预演计划导入现有手动工作流步骤编辑器，核对目标与项目后保存定义再走真实审批执行"
                                >
                                  <ListTree size={14} />
                                  导入手动工作流编辑器
                                </button>
                              ) : null}
                              {run.conversationId ? (
                                <button
                                  type="button"
                                  className="btn"
                                  onClick={() => actions.openConversation(run.conversationId!)}
                                >
                                  <MessageSquare size={15} />
                                  原会话
                                </button>
                              ) : null}
                              {!runPreview && (run.state === 'running' || run.state === 'planning' || run.state === 'queued') ? (
                                <button
                                  type="button"
                                  className="btn"
                                  onClick={() => void applyAction('pause')}
                                  disabled={!!actionBusy}
                                >
                                  {actionBusy === 'pause' ? (
                                    <Loader2 className="page-spin" size={14} />
                                  ) : (
                                    <Pause size={14} />
                                  )}
                                  暂停
                                </button>
                              ) : null}
                              {!runPreview && run.state === 'paused' ? (
                                <button
                                  type="button"
                                  className="btn primary"
                                  onClick={() => void applyAction('resume')}
                                  disabled={!!actionBusy}
                                >
                                  {actionBusy === 'resume' ? (
                                    <Loader2 className="page-spin" size={14} />
                                  ) : (
                                    <Play size={14} />
                                  )}
                                  继续
                                </button>
                              ) : null}
                              {!runPreview && !runTerminal ? (
                                <button
                                  type="button"
                                  className="btn"
                                  onClick={() => void applyAction('stop')}
                                  disabled={!!actionBusy}
                                >
                                  {actionBusy === 'stop' ? (
                                    <Loader2 className="page-spin" size={14} />
                                  ) : (
                                    <Square size={13} />
                                  )}
                                  停止
                                </button>
                              ) : null}
                            </div>
                          </div>

                          {runPreview ? (
                            <p className="page-notice page-notice--warn" role="status">
                              规则规划预演（未真实派发或执行）：
                              {runPreviewReason ||
                                '规则编排尚未接入受控任务调度器，步骤仅用于查看，不会产生真实执行结果。'}
                              点击「导入手动工作流编辑器」核对目标、项目与执行者并保存定义后，再点击运行走真实审批流程。
                            </p>
                          ) : null}

                          {run.error ? (
                            <p className="page-notice page-notice--error" role="alert">
                              运行错误：{run.error}
                            </p>
                          ) : null}

                          <div className={`ow-layout ${liveMode ? 'af-live' : ''}`}>
                            <StepDiagram
                              items={diagramItems}
                              depsOf={(id) => steps.find((step) => step.stepId === id)?.dependsOn}
                              selectedId={selectedStepIdResolved}
                              onSelect={(id) => setSelectedStepId(id)}
                            />
                            {liveMode ? (
                              <div className="dt-head af-stream-title">
                                <History size={16} />
                                <b className="dt-grow">
                                  {run.state === 'planning' ? 'Matrix 正在规划' : '执行流'}
                                </b>
                                <small>
                                  {runningCount > 0
                                    ? `${runningCount} 项执行中`
                                    : runStateLabel(run.state)}
                                </small>
                              </div>
                            ) : null}
                            {liveMode ? eventsList : null}
                            <div className="dt-detail dt-task-detail ow-worker">
                              {selectedStep ? (
                                <>
                                  <div className="dt-head">
                                    <b className="dt-grow">
                                      {selectedStep.title || selectedStep.stepId}
                                    </b>
                                    <small data-dt-state={stepStateLabel(selectedStep.state)}>
                                      {stepStateLabel(selectedStep.state)}
                                    </small>
                                  </div>
                                  <div className="dt-head">
                                    <small className="dt-grow">
                                      {selectedStep.gate ? '决策门' : 'Worker'} ·{' '}
                                      {selectedStep.owner
                                        ? targetNameOf(selectedStep.owner)
                                        : selectedStep.workerId || '执行者'}{' '}
                                      · {projectTextOf(selectedStep.projectId)}
                                      {selectedStep.workerId
                                        ? ` · ${selectedStep.workerId}`
                                        : ''}
                                    </small>
                                  </div>

                                  {selectedStep.dependsOn && selectedStep.dependsOn.length > 0 ? (
                                    <details className="ow-inputs" open>
                                      <summary>
                                        <ChevronDown size={13} />
                                        前置依赖 · {selectedStep.dependsOn.length}
                                      </summary>
                                      {selectedStep.dependsOn.map((depId) => {
                                        const dep = steps.find((step) => step.stepId === depId)
                                        return (
                                          <div className="ow-parent" key={depId}>
                                            <button
                                              type="button"
                                              className="dt-jump"
                                              onClick={() => setSelectedStepId(depId)}
                                            >
                                              <Link2 size={13} />
                                              {dep?.title || depId}
                                            </button>
                                            <small>
                                              {dep ? stepStateLabel(dep.state) : '未知步骤'}
                                            </small>
                                          </div>
                                        )
                                      })}
                                    </details>
                                  ) : null}

                                  {selectedStep.error ? (
                                    <p className="page-notice page-notice--error">
                                      步骤错误：{selectedStep.error}
                                    </p>
                                  ) : null}

                                  {selectedStep.output !== undefined &&
                                  selectedStep.output !== null ? (
                                    <div className="dt-prose page-step-output">
                                      <b>输出</b>
                                      <div>{formatOutput(selectedStep.output)}</div>
                                    </div>
                                  ) : null}

                                  {selectedAttempts.length > 0 ? (
                                    <div className="ow-stream">
                                      {selectedAttempts.map((attempt, index) => (
                                        <details
                                          className="ow-dispatch"
                                          key={attempt.attemptId}
                                          open={index === selectedAttempts.length - 1}
                                        >
                                          <summary>
                                            <ChevronDown size={13} />
                                            尝试 {index + 1} · {attempt.attemptId} ·{' '}
                                            {stepStateLabel(attempt.state)}
                                          </summary>
                                          {attempt.error ? (
                                            <p className="page-notice page-notice--error">
                                              {attempt.error}
                                            </p>
                                          ) : null}
                                          {(attempt.messages ?? []).map((message, messageIndex) => (
                                            <div
                                              className="ow-message"
                                              key={`${attempt.attemptId}-msg-${messageIndex}`}
                                            >
                                              <div className="dt-head">
                                                <b className="dt-grow">
                                                  {message.role === 'user'
                                                    ? '我'
                                                    : message.role || '系统'}
                                                </b>
                                                {message.time ? (
                                                  <time>{formatClock(message.time)}</time>
                                                ) : null}
                                              </div>
                                              <div>{message.text}</div>
                                            </div>
                                          ))}
                                          {attempt.output !== undefined &&
                                          attempt.output !== null ? (
                                            <div className="ow-console">
                                              {formatOutput(attempt.output)}
                                            </div>
                                          ) : null}
                                          {attempt.tools && attempt.tools.length > 0 ? (
                                            <div className="ow-console">
                                              {formatOutput(attempt.tools)}
                                            </div>
                                          ) : null}
                                        </details>
                                      ))}
                                    </div>
                                  ) : null}

                                  {runPreview ? (
                                    <small className="page-step-hint">
                                      预演计划未派发此步骤；受控调度器不会被调用来伪造运行或完成状态。
                                    </small>
                                  ) : pausedHint ? (
                                    <small className="page-step-hint">
                                      运行已暂停，请先点击「继续」后再处理此步骤。
                                    </small>
                                  ) : showNoteBox ? (
                                    <textarea
                                      className="page-note"
                                      rows={2}
                                      maxLength={4000}
                                      value={note}
                                      onChange={(event) => {
                                        setNote(event.target.value)
                                        if (actionError) setActionError('')
                                      }}
                                      placeholder={
                                        canDecide
                                          ? '审批意见（可选）'
                                          : canRetry
                                            ? '补充指令（可选，随重试发送）'
                                            : selectedStepState === 'waiting_reply'
                                              ? '答复当前问题，继续本次尝试'
                                              : '补充指令给当前执行者（不中断运行）'
                                      }
                                      aria-label="步骤消息或审批意见"
                                    />
                                  ) : runTerminal ? (
                                    <small className="page-step-hint">
                                      {run.state === 'failed'
                                        ? '运行已失败，请在左侧选择失败步骤后使用「重试此步骤」手动恢复；重试只会创建新的尝试，不会覆盖历史尝试。'
                                        : `运行已结束（${runStateLabel(run.state)}），不能再执行步骤操作。`}
                                    </small>
                                  ) : null}

                                  {canDecide ? (
                                    <div className="dt-wrap ow-respond">
                                      <button
                                        type="button"
                                        className="btn"
                                        onClick={() => void applyAction('reject')}
                                        disabled={!!actionBusy}
                                      >
                                        {actionBusy === 'reject' ? (
                                          <Loader2 className="page-spin" size={14} />
                                        ) : null}
                                        退回
                                      </button>
                                      <button
                                        type="button"
                                        className="btn primary"
                                        onClick={() => void applyAction('approve')}
                                        disabled={!!actionBusy}
                                      >
                                        {actionBusy === 'approve' ? (
                                          <Loader2 className="page-spin" size={14} />
                                        ) : (
                                          <Check size={14} />
                                        )}
                                        批准继续
                                      </button>
                                    </div>
                                  ) : null}

                                  {canMessage ? (
                                    <div className="dt-wrap ow-respond">
                                      <button
                                        type="button"
                                        className="btn primary"
                                        onClick={() => void applyAction('message')}
                                        disabled={!!actionBusy || !note.trim()}
                                      >
                                        {actionBusy === 'message' ? (
                                          <Loader2 className="page-spin" size={14} />
                                        ) : (
                                          <MessageSquare size={14} />
                                        )}
                                        {selectedStepState === 'waiting_reply'
                                          ? '答复'
                                          : '发送指令'}
                                      </button>
                                    </div>
                                  ) : null}

                                  {canRetry ? (
                                    <div className="dt-wrap ow-respond">
                                      <button
                                        type="button"
                                        className="btn primary"
                                        onClick={() => void applyAction('retry')}
                                        disabled={!!actionBusy}
                                        aria-busy={actionBusy === 'retry'}
                                        title={
                                          run.state === 'failed'
                                            ? '手动重试失败步骤：创建新的尝试，不覆盖历史尝试'
                                            : '重试失败步骤'
                                        }
                                      >
                                        {actionBusy === 'retry' ? (
                                          <Loader2 className="page-spin" size={14} />
                                        ) : (
                                          <RefreshCw size={14} />
                                        )}
                                        {actionBusy === 'retry'
                                          ? '提交重试中…'
                                          : note.trim()
                                            ? '发送并重试'
                                            : '重试此步骤'}
                                      </button>
                                    </div>
                                  ) : null}

                                  {!runTerminal &&
                                  !pausedHint &&
                                  !showNoteBox &&
                                  selectedStepState !== 'completed' &&
                                  selectedStepState !== 'stopped' ? (
                                    <small className="page-step-hint">
                                      {selectedStepState === 'waiting_decision'
                                        ? '该步骤是决策门，等待审批动作（需要当前尝试记录）。'
                                        : selectedStepState === 'pending'
                                          ? '等待上游依赖完成后派发。'
                                          : '当前步骤状态没有可执行的动作。'}
                                    </small>
                                  ) : null}
                                </>
                              ) : (
                                <div className="dt-blank">在左侧选择一个步骤查看详情。</div>
                              )}
                            </div>
                          </div>

                          {actionError ? <ErrorLine message={actionError} /> : null}

                          {!liveMode ? (
                            <details className="af-logs" open>
                              <summary>
                                <History size={14} />
                                运行事件 · {sortedEvents.length}
                              </summary>
                              {eventsList}
                            </details>
                          ) : null}

                          {run.summary ? (
                            <div className="dt-detail dt-prose page-run-summary">
                              <b>运行汇总</b>
                              <div>{run.summary}</div>
                            </div>
                          ) : null}
                        </>
                      ) : null}
                    </>
                  ) : (
                    <>
                      {defsError ? (
                        <p className="cat-notice warn" role="alert">
                          加载工作流定义失败：{defsError}{' '}
                          <button
                            type="button"
                            className="btn"
                            onClick={() => void loadDefinitions()}
                          >
                            重试
                          </button>
                        </p>
                      ) : null}

                      {showDefForm ? (
                        <form
                          className="cat-form page-form-card page-def-form"
                          onSubmit={submitDefinition}
                          autoComplete="off"
                        >
                          <div className="between">
                            <h3>新建手动工作流定义（实际执行）</h3>
                            <button
                              type="button"
                              className="icon"
                              aria-label="收起表单"
                              title="收起表单"
                              onClick={() => setShowDefForm(false)}
                              disabled={defBusy === 'create'}
                            >
                              <X size={16} />
                            </button>
                          </div>
                          {defFormError ? (
                            <p className="cat-notice warn" role="alert">
                              {defFormError}
                            </p>
                          ) : null}
                          <div className="cat-pair">
                            <label className="cat-field">
                              <span>名称</span>
                              <input
                                value={defName}
                                onChange={(event) => setDefName(event.target.value)}
                                maxLength={200}
                                required
                                placeholder="例如 发布前跨仓检查"
                                disabled={defBusy === 'create'}
                              />
                            </label>
                            <label className="cat-field">
                              <span>负责人</span>
                              <select
                                value={defOwnerKey}
                                onChange={(event) => setDefOwnerKey(event.target.value)}
                                disabled={defBusy === 'create'}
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
                                value={defSpaceId}
                                onChange={(event) => {
                                  const nextId = event.target.value
                                  setDefSpaceId(nextId)
                                  const space = spaceOptions.find((item) => item.id === nextId)
                                  setDefProjectIds((current) =>
                                    space
                                      ? current.filter((id) =>
                                          (space.projectIds ?? []).includes(id),
                                        )
                                      : current,
                                  )
                                }}
                                disabled={defBusy === 'create'}
                              >
                                <option value="">不绑定空间</option>
                                {spaceOptions.map((space) => (
                                  <option key={space.id} value={space.id}>
                                    {space.name || space.id}
                                  </option>
                                ))}
                              </select>
                            </label>
                            <label className="cat-field">
                              <span>目标（可选）</span>
                              <input
                                value={defGoal}
                                onChange={(event) => setDefGoal(event.target.value)}
                                maxLength={4000}
                                placeholder="这次工作流要达成的结果"
                                disabled={defBusy === 'create'}
                              />
                            </label>
                          </div>
                          <div className="cat-field">
                            <span>关联项目（可选）</span>
                            <div className="page-inline-checks" role="group" aria-label="关联项目">
                              {defProjectOptions.length === 0 ? (
                                <small>没有可选项目</small>
                              ) : (
                                defProjectOptions.map((project) => (
                                  <label className="cat-check" key={project.id}>
                                    <input
                                      type="checkbox"
                                      checked={defProjectIds.includes(project.id)}
                                      disabled={defBusy === 'create'}
                                      onChange={(event) =>
                                        setDefProjectIds((current) =>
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
                          <div className="dt-head dt-wide page-def-steps-head">
                            <b className="dt-grow">任务与依赖</b>
                            <button
                              type="button"
                              className="btn"
                              onClick={addDefStep}
                              disabled={defBusy === 'create'}
                            >
                              <Plus size={14} />
                              添加任务
                            </button>
                          </div>
                          <div className="page-def-steps-list">
                            {defSteps.map((step, index) => (
                              <div className="dt-step" key={index}>
                                <div className="dt-head dt-wide">
                                  <b className="dt-seq">{index + 1}</b>
                                  <label className="dt-field">
                                    <span>任务</span>
                                    <input
                                      value={step.title}
                                      onChange={(event) =>
                                        updateDefStep(index, { title: event.target.value })
                                      }
                                      placeholder="任务名称"
                                      maxLength={120}
                                      disabled={defBusy === 'create'}
                                    />
                                  </label>
                                  <label className="dt-field page-def-step-id">
                                    <span>步骤 ID</span>
                                    <input
                                      value={step.id}
                                      onChange={(event) =>
                                        changeDefStepId(index, event.target.value)
                                      }
                                      placeholder="例如 INV"
                                      maxLength={40}
                                      disabled={defBusy === 'create'}
                                    />
                                  </label>
                                  <label className="dt-check">
                                    <input
                                      type="checkbox"
                                      checked={step.gate}
                                      onChange={(event) =>
                                        updateDefStep(index, { gate: event.target.checked })
                                      }
                                      disabled={defBusy === 'create'}
                                    />
                                    决策门
                                  </label>
                                  <button
                                    type="button"
                                    className="icon dt-icon"
                                    aria-label={`移除任务 ${index + 1}`}
                                    title="移除任务"
                                    onClick={() => removeDefStep(index)}
                                    disabled={defBusy === 'create' || defSteps.length <= 1}
                                  >
                                    <X size={15} />
                                  </button>
                                </div>
                                <label className="dt-field">
                                  <span>负责人</span>
                                  <select
                                    value={step.ownerKey}
                                    onChange={(event) =>
                                      updateDefStep(index, { ownerKey: event.target.value })
                                    }
                                    disabled={defBusy === 'create'}
                                  >
                                    {targets.length === 0 ? (
                                      <option value="">没有可用目标</option>
                                    ) : null}
                                    {step.ownerKey &&
                                    !targets.some((target) => targetKeyOf(target) === step.ownerKey) ? (
                                      <option value={step.ownerKey}>
                                        当前不可用 · {step.ownerKey}
                                      </option>
                                    ) : null}
                                    {targets.map((target) => (
                                      <option key={targetKeyOf(target)} value={targetKeyOf(target)}>
                                        {target.name} · {target.kind}
                                      </option>
                                    ))}
                                  </select>
                                </label>
                                <label className="dt-field">
                                  <span>仓库 / 项目</span>
                                  <select
                                    value={step.projectId}
                                    onChange={(event) =>
                                      updateDefStep(index, { projectId: event.target.value })
                                    }
                                    disabled={defBusy === 'create'}
                                  >
                                    {defProjectOptions.length === 0 ? (
                                      <option value="">没有可选项目</option>
                                    ) : null}
                                    {step.projectId &&
                                    !defProjectOptions.some(
                                      (project) => project.id === step.projectId,
                                    ) ? (
                                      <option value={step.projectId}>
                                        当前 · {step.projectId}
                                      </option>
                                    ) : null}
                                    {defProjectOptions.map((project) => (
                                      <option key={project.id} value={project.id}>
                                        {project.name} · {project.code}
                                      </option>
                                    ))}
                                  </select>
                                </label>
                                <label className="dt-field dt-wide">
                                  <span>{step.gate ? '通过条件' : '预期输出'}</span>
                                  <input
                                    value={step.output}
                                    onChange={(event) =>
                                      updateDefStep(index, { output: event.target.value })
                                    }
                                    placeholder={
                                      step.gate
                                        ? '确认什么之后可以继续？'
                                        : '例如：回归结果与风险清单'
                                    }
                                    maxLength={500}
                                    disabled={defBusy === 'create'}
                                  />
                                </label>
                                {index > 0 ? (
                                  <div className="dt-field dt-wide">
                                    <span>前置依赖 · 不勾选时可并行派发</span>
                                    <div className="dt-wrap">
                                      {defSteps.slice(0, index).map((previous, previousIndex) => (
                                        <label className="dt-check" key={previousIndex}>
                                          <input
                                            type="checkbox"
                                            checked={
                                              !!previous.id.trim() &&
                                              step.dependsOn.includes(previous.id.trim())
                                            }
                                            disabled={defBusy === 'create' || !previous.id.trim()}
                                            onChange={(event) =>
                                              toggleDefDependency(
                                                index,
                                                previous.id.trim(),
                                                event.target.checked,
                                              )
                                            }
                                          />
                                          {previousIndex + 1}. {previous.title || previous.id || '未命名任务'}
                                        </label>
                                      ))}
                                    </div>
                                  </div>
                                ) : null}
                              </div>
                            ))}
                          </div>
                          {defSteps.length > 1 ? (
                            <button
                              type="button"
                              className="btn page-def-add-step"
                              onClick={addDefStep}
                              disabled={defBusy === 'create'}
                            >
                              <Plus size={14} />
                              追加任务
                            </button>
                          ) : null}
                          <details
                            className="page-def-advanced"
                            open={defAdvancedOpen}
                            onToggle={(event) =>
                              setDefAdvancedOpen((event.currentTarget as HTMLDetailsElement).open)
                            }
                          >
                            <summary>
                              高级：步骤 JSON{defJsonDirty ? ' · 已手动修改' : ''}
                            </summary>
                            <label className="cat-field">
                              <span>
                                步骤 JSON（数组，字段：id, title, owner, projectId, output, dependsOn, gate）
                              </span>
                              <textarea
                                className="page-mono-input"
                                rows={10}
                                value={defStepsText}
                                onChange={(event) => {
                                  setDefStepsText(event.target.value)
                                  setDefJsonDirty(true)
                                }}
                                spellCheck={false}
                                disabled={defBusy === 'create'}
                              />
                            </label>
                            <div className="dt-wrap page-def-advanced-actions">
                              <button
                                type="button"
                                className="btn"
                                onClick={applyDefJsonToForm}
                                disabled={defBusy === 'create'}
                              >
                                应用到步骤表单
                              </button>
                              <button
                                type="button"
                                className="btn"
                                onClick={resetDefTemplate}
                                disabled={defBusy === 'create'}
                              >
                                按当前负责人重置模板
                              </button>
                              <small className="page-inline-note">
                                {defJsonDirty
                                  ? 'JSON 已修改，提交时以 JSON 为准；可点击「应用到步骤表单」同步回表单。'
                                  : '步骤表单的修改会同步更新此处 JSON。'}
                              </small>
                            </div>
                          </details>
                          <div className="cat-footer">
                            <button
                              type="button"
                              className="btn"
                              onClick={() => setShowDefForm(false)}
                              disabled={defBusy === 'create'}
                            >
                              取消
                            </button>
                            <button
                              type="submit"
                              className="btn primary"
                              disabled={defBusy === 'create' || targets.length === 0}
                            >
                              {defBusy === 'create' ? '创建中…' : '创建定义'}
                            </button>
                          </div>
                        </form>
                      ) : null}

                      {!conversationId ? (
                        <p className="page-notice page-notice--warn">
                          手动运行工作流需要一个活动会话；请先打开或新建一个会话。仍可查看和创建定义。
                        </p>
                      ) : null}
                      <p className="page-inline-note">
                        手动工作流（实际执行）通过受控任务调度器只读执行并回写真实结果；提交后由应用内推进循环自动同步状态（无需保持页面打开，服务关闭后停止）。运行前会话必须已关联步骤所属项目（不会自动扩展范围或放权），审批门仍需人工批准。fixture 演示模型、不可用执行对象或范围不符会明确失败且不会伪造完成。从预演计划导入后，请先核对目标、项目、负责人与步骤，点击「创建定义」保存后再运行。
                      </p>

                      {defsLoading && definitions.length === 0 ? (
                        <LoadingLine label="加载工作流定义…" />
                      ) : definitions.length === 0 ? (
                        <div className="dt-blank">
                          <ListTree size={24} />
                          <span>
                            还没有手动工作流定义。点击「新建定义」编写步骤依赖，或从预演计划生成后一键导入。
                          </span>
                          <button
                            type="button"
                            className="btn primary"
                            onClick={openDefCreate}
                          >
                            <Plus size={14} />
                            新建定义
                          </button>
                        </div>
                      ) : (
                        <>
                          <div className="dt-table">
                            {definitions.map((definition) => {
                              const ownerTarget =
                                definition.owner ?? null
                              return (
                                <div className="dt-item" key={definition.id}>
                                  <button
                                    type="button"
                                    className="dt-task"
                                    aria-pressed={previewDefinition?.id === definition.id}
                                    onClick={() => setSelectedDefId(definition.id)}
                                  >
                                    <span className="dt-user">
                                      <ListTree size={15} />
                                    </span>
                                    <span className="dt-stack dt-grow">
                                      <b className="ellipsis">{definition.name}</b>
                                      <small className="ellipsis">
                                        {ownerTarget ? targetNameOf(ownerTarget) : '未指定负责人'} ·{' '}
                                        {definition.steps.length} 步 ·{' '}
                                        {definition.projectIds.length > 0
                                          ? definition.projectIds
                                              .map((id) => projectCodeOf(id))
                                              .join(' + ')
                                          : '未限定项目'}
                                      </small>
                                    </span>
                                    <small>{definition.spaceId ? `空间 ${definition.spaceId}` : '无空间'}</small>
                                    <Pill tone={definition.state === 'ready' ? 'ok' : 'muted'}>
                                      {definition.state || 'ready'} · v{definition.version}
                                    </Pill>
                                  </button>
                                  <div className="dt-head">
                                    <button
                                      type="button"
                                      className="btn primary"
                                      onClick={() => void runDefinition(definition)}
                                      disabled={
                                        !conversationId ||
                                        defBusy === `run:${definition.id}` ||
                                        !workflowsEnabled ||
                                        definition.state === 'archived'
                                      }
                                      title={
                                        !conversationId
                                          ? '请先打开或新建一个会话'
                                          : definition.state === 'archived'
                                            ? '已归档的定义不能运行'
                                            : '运行该工作流定义'
                                      }
                                    >
                                      {defBusy === `run:${definition.id}` ? (
                                        <Loader2 className="page-spin" size={14} />
                                      ) : (
                                        <Play size={14} />
                                      )}
                                      运行
                                    </button>
                                  </div>
                                </div>
                              )
                            })}
                          </div>

                          {previewDefinition ? (
                            <div className="dt-detail page-def-preview">
                              <div className="between">
                                <b>{previewDefinition.name}</b>
                                <small>
                                  {previewDefinition.steps.length} 个步骤 · v
                                  {previewDefinition.version}
                                  {previewDefinition.goal ? ` · ${previewDefinition.goal}` : ''}
                                </small>
                              </div>
                              <ol className="page-def-steps">
                                {previewDefinition.steps.map((step) => (
                                  <li key={step.id}>
                                    <b>
                                      {step.id} · {step.title}
                                    </b>
                                    <small>
                                      {targetNameOf(step.owner)} · {projectTextOf(step.projectId)}
                                      {step.gate ? ' · 决策门' : ''}
                                      {step.dependsOn && step.dependsOn.length > 0
                                        ? ` · 依赖 ${step.dependsOn.join('、')}`
                                        : ''}
                                    </small>
                                    <span>产出：{step.output}</span>
                                  </li>
                                ))}
                              </ol>
                            </div>
                          ) : null}
                        </>
                      )}
                    </>
                  )}
                </div>
              </div>
            </div>
          </div>
        </div>
      </div>
    </PageDialog>
  )
}
