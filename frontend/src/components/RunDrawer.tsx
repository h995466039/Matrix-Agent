import {
  Activity,
  AlertTriangle,
  BadgeCheck,
  Bot,
  CircleCheck,
  CircleDashed,
  CircleX,
  Clock3,
  FileDiff,
  FlaskConical,
  GitCommitHorizontal,
  Layers3,
  ListChecks,
  MessageSquare,
  Package,
  Pause,
  Play,
  Radio,
  RefreshCw,
  ScanLine,
  Send,
  ShieldAlert,
  ShieldCheck,
  SlidersHorizontal,
  Square,
  UserCog,
  Wrench,
  X,
} from 'lucide-react'
import { useEffect, useId, useRef, useState } from 'react'
import type { FormEvent, KeyboardEvent } from 'react'
import type {
  AcceptanceCheckState,
  DiffFile,
  EventKind,
  Harness,
  NodeStep,
  Project,
  Run,
} from '../types'
import {
  apiErrorMessage,
  getArtifact,
  getRun,
  getRunDiff,
  getRunLogs,
  requestAdversarialReview,
  subscribeToEvents,
  updateRunHandoff,
} from '../api'
import type { RunDiffPayload } from '../api'
import { useDialog } from '../hooks'
import { useLocale } from '../LocaleContext'
import {
  formatElapsed,
  formatTimestamp,
  getAcceptanceCheckStateLabel,
  getArtifactKindLabel,
  getCapabilityLabel,
  getCrossReviewLabel,
  getEventKindLabel,
  getStepProgressCounts,
  getStepStateLabel,
  getTestCaseStatusLabel,
} from '../utils'
import { ArtifactKindGlyph, ArtifactPreview, UnifiedDiff } from './ArtifactPreview'
import { HarnessTag } from './HarnessTag'
import { StatusPill } from './StatusPill'
import { Collapsible } from './ui/Collapsible'
import { Picker } from './ui/Picker'

type DrawerTab =
  | 'overview'
  | 'steps'
  | 'results'
  | 'diff'
  | 'artifacts'
  | 'activity'
  | 'controls'

type ActivityView = 'events' | 'logs'

interface LocalizedFeedback {
  zh: string
  en: string
}

interface RunDrawerProps {
  open: boolean
  run: Run | null
  project?: Project
  onClose: () => void
  onGuide: (runId: string, message: string) => void
  onTogglePause: (runId: string) => void
  onCancel: (runId: string) => void
  onRetry: (runId: string) => void
  onReassign: (runId: string, harness: Harness) => void
  onAcceptEvidence: (runId: string) => void
  onOpenCollaboration: (missionId: string) => void
}

function StepMeter({ steps }: { steps: NodeStep[] }) {
  return (
    <span className="drawer-step-meter" aria-hidden="true">
      {steps.map((step) => (
        <span
          className={`drawer-step-meter__segment is-${step.state}`}
          key={step.id}
        />
      ))}
    </span>
  )
}

function EventKindGlyph({ kind }: { kind: EventKind }) {
  const Icon = {
    tool: Wrench,
    test: FlaskConical,
    commit: GitCommitHorizontal,
    signal: Radio,
    state: Activity,
    artifact: Package,
    approval: ShieldCheck,
    probe: ScanLine,
  }[kind]

  return (
    <span className="drawer-event-glyph" data-kind={kind} aria-hidden="true">
      <Icon size={14} strokeWidth={1.8} />
    </span>
  )
}

function AcceptanceGlyph({ state }: { state: AcceptanceCheckState }) {
  if (state === 'passed') return <CircleCheck size={16} aria-hidden="true" />
  if (state === 'blocked') return <CircleX size={16} aria-hidden="true" />
  if (state === 'active') return <CircleDashed size={16} aria-hidden="true" />
  return <CircleDashed size={16} aria-hidden="true" />
}

function diffStatusLabel(
  status: DiffFile['status'],
  translate: (zh: string, en: string) => string,
) {
  if (status === 'added') return translate('新增', 'Added')
  if (status === 'deleted') return translate('删除', 'Deleted')
  return translate('修改', 'Modified')
}

interface LogChunk {
  runId: string
  offset: number
  lines: string[]
}

interface DiffEventPayload extends RunDiffPayload {
  runId: string
}

function parseLogChunk(payload: unknown): LogChunk | null {
  if (!payload || typeof payload !== 'object') return null
  const record = payload as Record<string, unknown>
  if (
    typeof record.runId !== 'string' ||
    typeof record.offset !== 'number' ||
    !Array.isArray(record.lines)
  ) {
    return null
  }
  return {
    runId: record.runId,
    offset: record.offset,
    lines: record.lines.filter((line): line is string => typeof line === 'string'),
  }
}

function parseDiffEvent(payload: unknown): DiffEventPayload | null {
  if (!payload || typeof payload !== 'object') return null
  const record = payload as Record<string, unknown>
  if (typeof record.runId !== 'string' || !Array.isArray(record.diffFiles)) {
    return null
  }
  return {
    runId: record.runId,
    filesTouched: Number(record.filesTouched) || 0,
    insertions: Number(record.insertions) || 0,
    deletions: Number(record.deletions) || 0,
    diffFiles: record.diffFiles as DiffFile[],
  }
}

export function RunDrawer({
  open,
  run: runProp,
  project,
  onClose,
  onGuide,
  onTogglePause,
  onCancel,
  onRetry,
  onReassign,
  onAcceptEvidence,
  onOpenCollaboration,
}: RunDrawerProps) {
  const { locale, copy, t } = useLocale()
  const [detailRun, setDetailRun] = useState<Run | null>(null)
  const run = detailRun && runProp && detailRun.id === runProp.id ? detailRun : runProp
  const dialogRef = useDialog(open && run !== null, onClose)
  const titleId = useId()
  const summaryId = useId()
  const tabBaseId = useId()
  const closeRef = useRef<HTMLButtonElement>(null)
  const keepRunRef = useRef<HTMLButtonElement>(null)
  const bodyRef = useRef<HTMLDivElement>(null)
  const [activeTab, setActiveTab] = useState<DrawerTab>('overview')
  const [activityView, setActivityView] = useState<ActivityView>('events')
  const [promptExpanded, setPromptExpanded] = useState(false)
  const [promptCopied, setPromptCopied] = useState(false)
  const [message, setMessage] = useState('')
  const [feedback, setFeedback] = useState<LocalizedFeedback | null>(null)
  const [confirmingCancel, setConfirmingCancel] = useState(false)
  const [reassignHarness, setReassignHarness] = useState<Harness>('DSH')
  const [selectedDiffPath, setSelectedDiffPath] = useState('')
  const [selectedArtifactId, setSelectedArtifactId] = useState('')
  const [logLines, setLogLines] = useState<string[]>([])
  const [logsLoading, setLogsLoading] = useState(false)
  const [logsError, setLogsError] = useState<{ zh: string; en: string } | null>(
    null,
  )
  const [liveDiff, setLiveDiff] = useState<RunDiffPayload | null>(null)
  const [handoffTitle, setHandoffTitle] = useState('')
  const [handoffSummary, setHandoffSummary] = useState('')
  const [handoffContent, setHandoffContent] = useState('')
  const [handoffBusy, setHandoffBusy] = useState(false)
  const [handoffFeedback, setHandoffFeedback] = useState<string | null>(null)
  const [reviewBusy, setReviewBusy] = useState<'pending' | Harness | null>(null)
  const [reviewFeedback, setReviewFeedback] = useState<LocalizedFeedback | null>(null)
  const logOffsetRef = useRef(0)
  const logScrollRef = useRef<HTMLOListElement>(null)

  useEffect(() => {
    if (!open || !runProp) {
      setDetailRun(null)
      return
    }
    let cancelled = false
    void getRun(runProp.id)
      .then((data) => {
        if (!cancelled) setDetailRun(data)
      })
      .catch(() => {
        // Fall back to the list snapshot when the detail fetch fails.
      })
    return () => {
      cancelled = true
    }
  }, [open, runProp?.id])

  useEffect(() => {
    const artifactId = run?.handoffArtifactId
    if (!open || !artifactId) {
      setHandoffTitle('')
      setHandoffSummary('')
      setHandoffContent('')
      setHandoffFeedback(null)
      return
    }
    let cancelled = false
    void getArtifact(artifactId)
      .then((artifact) => {
        if (cancelled) return
        setHandoffTitle(artifact.title ?? artifact.name)
        setHandoffSummary(artifact.summary)
        setHandoffContent(artifact.content)
      })
      .catch(() => {
        // Keep the editor usable even if the preview cannot be fetched.
      })
    return () => {
      cancelled = true
    }
  }, [open, run?.handoffArtifactId])

  const allowedHarnessKey = project?.allowedHarnesses.join('|') ?? ''
  const alternateHarnesses = (project?.allowedHarnesses ?? []).filter(
    (harness) => harness !== run?.harness,
  )

  useEffect(() => {
    if (!open) return
    const alternates = (project?.allowedHarnesses ?? []).filter(
      (harness) => harness !== run?.harness,
    )

    setActiveTab('overview')
    setActivityView('events')
    setPromptExpanded(false)
    setPromptCopied(false)
    setMessage('')
    setFeedback(null)
    setConfirmingCancel(false)
    setReassignHarness(alternates[0] ?? run?.harness ?? 'DSH')
    setSelectedDiffPath(run?.evidence.diffFiles[0]?.path ?? '')
    setSelectedArtifactId(run?.evidence.artifacts[0]?.id ?? '')
  }, [
    allowedHarnessKey,
    open,
    project?.id,
    run?.evidence.artifacts,
    run?.evidence.diffFiles,
    run?.harness,
    run?.id,
  ])

  useEffect(() => {
    if (!open) return
    const frame = window.requestAnimationFrame(() => closeRef.current?.focus())
    return () => window.cancelAnimationFrame(frame)
  }, [open, run?.id])

  useEffect(() => {
    if (confirmingCancel) keepRunRef.current?.focus()
  }, [confirmingCancel])

  useEffect(() => {
    if (bodyRef.current) bodyRef.current.scrollTop = 0
  }, [activeTab])

  useEffect(() => {
    if (!open || !run) return

    const runId = run.id
    const initialRawLogs = run.result.rawLogs
    const buffered: LogChunk[] = []
    let initialized = false
    let cancelled = false

    logOffsetRef.current = 0
    setLogLines([])
    setLogsLoading(true)
    setLogsError(null)
    setLiveDiff(null)

    const appendChunk = (chunk: LogChunk) => {
      if (chunk.runId !== runId || chunk.lines.length === 0) return
      const end = chunk.offset + chunk.lines.length
      if (end <= logOffsetRef.current) return
      const skip = Math.max(0, logOffsetRef.current - chunk.offset)
      const incoming = chunk.lines.slice(skip)
      if (incoming.length === 0) return
      logOffsetRef.current = end
      setLogLines((current) => {
        const merged = [...current, ...incoming]
        return merged.length > 5000 ? merged.slice(merged.length - 5000) : merged
      })
    }

    const unsubscribe = subscribeToEvents(
      {
        onEvent: (type, payload) => {
          if (type === 'run.log.chunk') {
            const chunk = parseLogChunk(payload)
            if (!chunk || chunk.runId !== runId) return
            if (!initialized) {
              buffered.push(chunk)
              return
            }
            appendChunk(chunk)
            return
          }

          if (type === 'run.diff.updated') {
            const diff = parseDiffEvent(payload)
            if (diff && diff.runId === runId) {
              setLiveDiff(diff)
            }
          }
        },
      },
      { runId },
    )

    void (async () => {
      let lines: string[] = []
      let offset = 0
      let loadError: { zh: string; en: string } | null = null

      try {
        for (let page = 0; page < 10; page += 1) {
          const result = await getRunLogs(runId, offset, 2000)
          if (cancelled) return
          lines.push(...result.lines)
          offset = result.nextOffset
          if (result.lines.length < 2000) break
        }
      } catch (error) {
        loadError = {
          zh: apiErrorMessage(error, 'zh'),
          en: apiErrorMessage(error, 'en'),
        }
        lines = [...initialRawLogs]
      }

      if (cancelled) return

      for (const chunk of buffered) {
        if (chunk.runId !== runId) continue
        const end = chunk.offset + chunk.lines.length
        if (end <= offset) continue
        const skip = Math.max(0, offset - chunk.offset)
        lines.push(...chunk.lines.slice(skip))
        offset = end
      }
      buffered.length = 0

      if (lines.length === 0 && initialRawLogs.length > 0) {
        lines = [...initialRawLogs]
      }
      logOffsetRef.current = offset
      setLogLines(lines.length > 5000 ? lines.slice(lines.length - 5000) : lines)
      setLogsError(loadError)
      setLogsLoading(false)
      initialized = true
    })()

    return () => {
      cancelled = true
      unsubscribe()
    }
    // The stream belongs to one run; prop refreshes must not reconnect it.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open, run?.id])

  useEffect(() => {
    if (!open || !run || activeTab !== 'diff') return
    let cancelled = false
    void getRunDiff(run.id)
      .then((diff) => {
        if (!cancelled) setLiveDiff(diff)
      })
      .catch(() => undefined)
    return () => {
      cancelled = true
    }
  }, [activeTab, open, run?.id])

  const reviewState = run?.result.crossReview.state
  useEffect(() => {
    if (!open || !run || reviewState !== 'reviewing') return
    let cancelled = false
    const timer = window.setInterval(() => {
      void getRun(run.id)
        .then((next) => {
          if (cancelled) return
          setDetailRun(next)
          if (next.result.crossReview.state !== 'reviewing') {
            window.clearInterval(timer)
          }
        })
        .catch(() => undefined)
    }, 3000)
    return () => {
      cancelled = true
      window.clearInterval(timer)
    }
  }, [open, reviewState, run?.id])

  useEffect(() => {
    if (!open || activeTab !== 'activity' || activityView !== 'logs') return
    const list = logScrollRef.current
    if (list) list.scrollTop = list.scrollHeight
  }, [activeTab, activityView, logLines.length, open])

  if (!run) return null

  const stepCounts = getStepProgressCounts(run.steps)
  const task = locale === 'zh' ? run.task : run.taskEn || run.task
  const mission =
    locale === 'zh' ? run.missionName : run.missionNameEn || run.missionName
  const phase = locale === 'zh' ? run.phase : run.phaseEn || run.phase
  const currentActivity =
    locale === 'zh'
      ? run.currentActivity
      : run.currentActivityEn || run.currentActivity
  const activeStep =
    locale === 'zh' ? stepCounts.activeLabel : stepCounts.activeLabelEn
  const startedAt = formatTimestamp(
    locale === 'zh' ? run.startedAt : run.startedAtEn || run.startedAt,
    locale,
  )
  const stateLabel = copy.states.run[run.state]
  const diffFiles = liveDiff?.diffFiles ?? run.evidence.diffFiles
  const filesTouched = liveDiff?.filesTouched ?? run.evidence.filesTouched
  const engineResult = (run.engineResult ?? '').trim()
  const engineResultVisible =
    engineResult.length > 0 &&
    engineResult !== run.result.summary.trim() &&
    engineResult !== run.result.summaryEn.trim()
  const promptText = (run.prompt ?? '').trim()
  const promptIsLong = promptText.length > 1200
  const insertions = liveDiff?.insertions ?? run.evidence.insertions
  const deletions = liveDiff?.deletions ?? run.evidence.deletions
  const displayLogs = logLines.length > 0 ? logLines : run.result.rawLogs
  const isLive =
    ['running', 'paused', 'waiting', 'blocked', 'queued'].includes(run.state)
  const selectedDiff =
    diffFiles.find((file) => file.path === selectedDiffPath) ??
    diffFiles[0] ??
    null
  const selectedArtifact =
    run.evidence.artifacts.find((artifact) => artifact.id === selectedArtifactId) ??
    run.evidence.artifacts[0] ??
    null

  const guideReason = !run.capabilities.includes('guide')
    ? t(
        `执行引擎 ${run.harness} 未声明中途引导能力。`,
        `The ${run.harness} harness did not advertise mid-run guidance.`,
      )
    : ['passed', 'failed', 'canceled'].includes(run.state)
      ? t(
          `当前节点为${stateLabel}，不可再注入引导。`,
          `Guidance is unavailable because this run is ${stateLabel.toLowerCase()}.`,
        )
      : null
  const pauseReason = !run.capabilities.includes('pause')
    ? t(
        `执行引擎 ${run.harness} 未声明暂停或恢复能力。`,
        `The ${run.harness} harness did not advertise pause or resume support.`,
      )
    : !['running', 'paused'].includes(run.state)
      ? t(
          `当前节点为${stateLabel}，暂停与恢复不可用。`,
          `Pause and resume are unavailable while this run is ${stateLabel.toLowerCase()}.`,
        )
      : null
  const cancelReason = !run.capabilities.includes('cancel')
    ? t(
        `执行引擎 ${run.harness} 未声明终止能力。`,
        `The ${run.harness} harness did not advertise cancellation support.`,
      )
    : ['passed', 'failed', 'canceled'].includes(run.state)
      ? t(
          `当前节点已处于${stateLabel}状态，无法再次终止。`,
          `This run is already ${stateLabel.toLowerCase()} and cannot be canceled again.`,
        )
      : null
  const retryReason = !['blocked', 'failed', 'canceled'].includes(run.state)
    ? t(
        `仅已阻断、已失败或已取消的节点支持重试；当前为${stateLabel}。`,
        `Retry is available only for blocked, failed, or canceled runs; this run is ${stateLabel.toLowerCase()}.`,
      )
    : null
  const reassignReason = !project
    ? t('缺少该节点的仓库路由信息。', 'Project routing data is unavailable for this run.')
    : !['waiting', 'blocked', 'paused', 'failed', 'canceled', 'queued'].includes(
          run.state,
        )
      ? t(
          `当前节点为${stateLabel}，需先暂停或停止后才能切换引擎。`,
          `Reassignment is unavailable while this run is ${stateLabel.toLowerCase()}.`,
        )
      : alternateHarnesses.length === 0
        ? t(
            '仓库允许列表中没有其他可交接的执行引擎。',
            'No other allowed execution harness is available for this repository.',
          )
        : null
  const evidenceReason = !run.capabilities.includes('evidence')
    ? t(
        `执行引擎 ${run.harness} 未声明证据验收能力。`,
        `The ${run.harness} harness did not advertise evidence acceptance.`,
      )
    : run.state === 'passed'
      ? t('该节点的证据已经验收。', 'Evidence has already been accepted for this run.')
      : run.evidence.testsFailed > 0
        ? t(
            `仍有 ${run.evidence.testsFailed} 项测试失败，需先修复后验收。`,
            `Resolve ${run.evidence.testsFailed} failing tests before acceptance.`,
          )
        : run.evidence.testsPassed === 0 &&
            !run.handoffArtifactId &&
            run.evidence.filesTouched === 0
          ? t(
              '证据检查点中没有通过的测试、变更文件或可验收的 handoff。',
              'No passing tests, changed files or handoff are recorded in the evidence checkpoint.',
            )
          : null

  const canGuide = guideReason === null
  const canPause = pauseReason === null
  const canCancel = cancelReason === null
  const canRetry = retryReason === null
  const canReassign = reassignReason === null
  const canAcceptEvidence = evidenceReason === null

  const guideNoteId = `${tabBaseId}-guide-note`
  const pauseNoteId = `${tabBaseId}-pause-note`
  const cancelNoteId = `${tabBaseId}-cancel-note`
  const retryNoteId = `${tabBaseId}-retry-note`
  const reassignNoteId = `${tabBaseId}-reassign-note`
  const evidenceNoteId = `${tabBaseId}-evidence-note`
  const confirmTitleId = `${tabBaseId}-cancel-confirm-title`

  const tabDefinitions = [
    { id: 'overview' as const, label: copy.drawer.tabs.overview, Icon: Layers3 },
    { id: 'steps' as const, label: copy.drawer.tabs.steps, Icon: ListChecks },
    { id: 'results' as const, label: copy.drawer.tabs.results, Icon: FlaskConical },
    { id: 'diff' as const, label: t('代码差异', 'Code diff'), Icon: FileDiff },
    { id: 'artifacts' as const, label: copy.drawer.labels.artifacts, Icon: Package },
    { id: 'activity' as const, label: copy.drawer.tabs.activity, Icon: Activity },
    { id: 'controls' as const, label: copy.drawer.tabs.controls, Icon: SlidersHorizontal },
  ]

  const handleTabKeyDown = (
    event: KeyboardEvent<HTMLButtonElement>,
    index: number,
  ) => {
    if (!['ArrowLeft', 'ArrowRight', 'Home', 'End'].includes(event.key)) return
    event.preventDefault()

    const nextIndex =
      event.key === 'Home'
        ? 0
        : event.key === 'End'
          ? tabDefinitions.length - 1
          : (index +
              (event.key === 'ArrowRight' ? 1 : -1) +
              tabDefinitions.length) %
            tabDefinitions.length
    const nextTab = tabDefinitions[nextIndex].id
    setActiveTab(nextTab)
    window.requestAnimationFrame(() =>
      document.getElementById(`${tabBaseId}-tab-${nextTab}`)?.focus(),
    )
  }

  const handleGuide = (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault()
    const cleanMessage = message.trim()
    if (!canGuide || !cleanMessage) return

    onGuide(run.id, cleanMessage)
    setMessage('')
    setFeedback({
      zh: `引导已追加到 ${run.id} 的活动时间线。`,
      en: `Guidance was appended to ${run.id}'s activity timeline.`,
    })
  }

  const handleCopyPrompt = async () => {
    if (!promptText) return
    try {
      await navigator.clipboard.writeText(promptText)
      setPromptCopied(true)
      window.setTimeout(() => setPromptCopied(false), 1600)
    } catch {
      setFeedback({
        zh: '无法写入剪贴板，请手动选择提示词复制。',
        en: 'Clipboard access was denied; select the prompt and copy it manually.',
      })
    }
  }

  const handleSaveHandoff = async () => {
    if (!run || handoffBusy || !handoffContent.trim()) return
    setHandoffBusy(true)
    setHandoffFeedback(null)
    try {
      await updateRunHandoff(run.id, {
        ...(handoffTitle.trim() ? { title: handoffTitle.trim() } : {}),
        ...(handoffSummary.trim() ? { summary: handoffSummary.trim() } : {}),
        content: handoffContent,
      })
      const fresh = await getRun(run.id)
      setDetailRun(fresh)
      setHandoffFeedback(t('handoff 已保存为新版本。', 'Handoff saved as a new version.'))
    } catch (error) {
      setHandoffFeedback(apiErrorMessage(error, locale))
    } finally {
      setHandoffBusy(false)
    }
  }

  const handlePause = () => {
    if (!canPause) return
    const isPaused = run.state === 'paused'
    onTogglePause(run.id)
    setFeedback({
      zh: isPaused ? '已请求恢复 · 执行器将从检查点继续。' : '已请求暂停 · 不会启动新的工作。',
      en: isPaused
        ? 'Resume requested · execution continues from the latest checkpoint.'
        : 'Pause requested · no new work will start.',
    })
  }

  const handleCancel = () => {
    if (!canCancel) return
    onCancel(run.id)
    setConfirmingCancel(false)
    setFeedback({
      zh: '运行已终止 · 已有活动记录与产物仍可审查。',
      en: 'Run canceled · the activity record and artifacts remain available.',
    })
  }

  const handleRetry = () => {
    if (!canRetry) return
    onRetry(run.id)
    setFeedback({
      zh: '重试已启动 · 历史失败记录保留并关联新的尝试。',
      en: 'Retry started · failed history is retained and linked to a fresh attempt.',
    })
  }

  const handleReassign = () => {
    if (!canReassign || !alternateHarnesses.includes(reassignHarness)) return
    onReassign(run.id, reassignHarness)
    setFeedback({
      zh: `已记录切换至 ${reassignHarness} 的执行引擎交接。`,
      en: `Harness handoff to ${reassignHarness} was recorded.`,
    })
  }

  const handleAcceptEvidence = () => {
    if (!canAcceptEvidence) return
    onAcceptEvidence(run.id)
    setFeedback({
      zh: '证据已验收 · 该运行节点将标记为已通过。',
      en: 'Evidence accepted · this run will be marked as passed.',
    })
  }

  const canRequestReview =
    run.turnKind === 'work' &&
    ['passed', 'completed', 'failed'].includes(run.state) &&
    run.result.crossReview.state !== 'reviewing'

  const handleAdversarialReview = (reviewer?: Harness) => {
    if (!canRequestReview || reviewBusy) return
    setReviewBusy(reviewer ?? 'pending')
    setReviewFeedback(null)
    void requestAdversarialReview(run.missionId, run.id, reviewer)
      .then((result) => {
        setDetailRun(result.run)
        setReviewFeedback({
          zh: `已交给 ${result.reviewer} 进行对抗审查（${result.review.id}）。`,
          en: `Handed to ${result.reviewer} for adversarial review (${result.review.id}).`,
        })
      })
      .catch((error: unknown) => {
        setReviewFeedback({
          zh: `无法发起审查：${apiErrorMessage(error, 'zh')}`,
          en: `Unable to request review: ${apiErrorMessage(error, 'en')}`,
        })
      })
      .finally(() => setReviewBusy(null))
  }

  const reviewInFlight = reviewBusy !== null || run.result.crossReview.state === 'reviewing'

  const currentEvents = run.events.slice(-5).reverse()
  const testTotal =
    run.evidence.testsPassed +
    run.evidence.testsFailed +
    run.evidence.testsSkipped

  return (
    <dialog
      ref={dialogRef}
      className="drawer"
      aria-labelledby={titleId}
      aria-describedby={summaryId}
      aria-modal="true"
    >
      <button
        type="button"
        className="drawer__backdrop"
        onClick={onClose}
        aria-label={copy.drawer.closeAria}
        tabIndex={-1}
      />

      <section className="drawer__panel">
        <header className="drawer__hero">
          <div className="drawer__hero-top">
            <div className="drawer__eyebrow">
              <span className="mono-label">
                {run.projectCode} / {run.id}
              </span>
              <span className="chip chip--amber">{copy.meta.demoTag}</span>
              <StatusPill state={run.state} compact />
              <HarnessTag harness={run.harness} />
            </div>
            <button
              ref={closeRef}
              type="button"
              className="icon-button drawer__close"
              onClick={onClose}
              aria-label={copy.drawer.closeAria}
            >
              <X size={18} aria-hidden="true" />
            </button>
          </div>

          <div className="drawer__title-row">
            <h2 id={titleId}>{task}</h2>
            <p id={summaryId}>
              {phase === currentActivity ? phase : `${phase} · ${currentActivity}`}
            </p>
            {run.stalled ? (
              <p className="drawer-stalled" role="status">
                {t(
                  `引擎已 ${run.idleSeconds ?? 0}s 没有输出，可能卡死。可查看日志或终止运行。`,
                  `No engine output for ${run.idleSeconds ?? 0}s. Check logs or cancel the run.`,
                )}
              </p>
            ) : null}
          </div>

          <div className="drawer__hero-meta">
            <div>
              <span>{copy.drawer.labels.project}</span>
              <strong>
                {run.projectCode} · {run.projectName}
              </strong>
            </div>
            <div>
              <span>{copy.drawer.labels.mission}</span>
              <strong>{mission}</strong>
            </div>
            <div>
              <span>{copy.drawer.labels.branch}</span>
              <strong className="mono">{run.branch}</strong>
            </div>
            <div>
              <span>{copy.drawer.labels.elapsed}</span>
              <strong className="mono">{formatElapsed(run.elapsedSeconds)}</strong>
            </div>
          </div>

          {run.threadId ? (
            <>
            <div className="drawer__hero-meta drawer__hero-meta--collab">
              <div>
                <span>{t('协作线程', 'Thread')}</span>
                <strong className="mono">{run.threadId}</strong>
              </div>
              <div>
                <span>{t('回合', 'Turn')}</span>
                <strong className="mono">
                  #{run.turnIndex ?? '?'} · {run.turnKind ?? 'work'} · {run.turnState ?? 'queued'}
                </strong>
              </div>
              <div>
                <span>{t('验收义务', 'Review')}</span>
                <strong>{run.reviewRequired === false ? t('无需验收', 'Not required') : t('需要验收', 'Required')}</strong>
              </div>
              <div>
                <span>{t('检查点', 'Checkpoint')}</span>
                <strong className="mono">{run.checkpointCommit?.slice(0, 12) || '—'}</strong>
              </div>
            </div>
            <div className="drawer-collab-actions">
              <div>
                <span>{t('触发消息', 'Trigger message')}</span>
                <strong className="mono">{run.triggerMessageId ?? '—'}</strong>
              </div>
              <button
                type="button"
                className="button button--ghost button--sm"
                onClick={() => onOpenCollaboration(run.missionId)}
              >
                <MessageSquare size={14} aria-hidden="true" />
                {t('打开协作房间', 'Open collaboration room')}
              </button>
            </div>
            </>
          ) : null}

          <div className="drawer__hero-progress">
            <div className="drawer__hero-progress-copy">
              <span>{copy.drawer.labels.stepsCompleted}</span>
              <strong className="mono">
                {stepCounts.done} / {stepCounts.total}
              </strong>
              {activeStep ? (
                <span className="drawer__active-step">{activeStep}</span>
              ) : stepCounts.total === 0 ? (
                <span className="drawer__active-step">
                  {t('尚无步骤', 'No steps yet')}
                </span>
              ) : stepCounts.done === stepCounts.total ? (
                <span className="drawer__active-step">
                  {t('全部步骤完成', 'All steps complete')}
                </span>
              ) : null}
            </div>
            <StepMeter steps={run.steps} />
          </div>
        </header>

        {run.handoffArtifactId && run.state === 'waiting' ? (
          <Collapsible
            className="drawer-handoff"
            summary={t('编辑 handoff 草稿', 'Edit handoff draft')}
            meta={run.handoffArtifactId}
          >
            <div className="drawer-handoff__body">
              <label>
                <span>{t('标题', 'Title')}</span>
                <input
                  value={handoffTitle}
                  onChange={(event) => setHandoffTitle(event.target.value)}
                />
              </label>
              <label>
                <span>{t('摘要', 'Summary')}</span>
                <input
                  value={handoffSummary}
                  onChange={(event) => setHandoffSummary(event.target.value)}
                />
              </label>
              <label>
                <span>{t('Markdown 全文', 'Markdown content')}</span>
                <textarea
                  rows={8}
                  value={handoffContent}
                  onChange={(event) => setHandoffContent(event.target.value)}
                />
              </label>
              <div className="drawer-handoff__actions">
                <button
                  type="button"
                  className="button button--secondary"
                  onClick={() => void handleSaveHandoff()}
                  disabled={handoffBusy || !handoffContent.trim()}
                >
                  {handoffBusy ? t('保存中…', 'Saving…') : t('保存 handoff', 'Save handoff')}
                </button>
                {handoffFeedback ? <span className="muted">{handoffFeedback}</span> : null}
              </div>
            </div>
          </Collapsible>
        ) : null}

        <div
          className="drawer__tabs"
          role="tablist"
          aria-label={copy.drawer.sectionsAria}
        >
          {tabDefinitions.map((tab, index) => (
            <button
              key={tab.id}
              id={`${tabBaseId}-tab-${tab.id}`}
              type="button"
              role="tab"
              className={`drawer__tab ${activeTab === tab.id ? 'is-active' : ''}`}
              aria-selected={activeTab === tab.id}
              aria-controls={`${tabBaseId}-panel-${tab.id}`}
              tabIndex={activeTab === tab.id ? 0 : -1}
              onClick={() => setActiveTab(tab.id)}
              onKeyDown={(event) => handleTabKeyDown(event, index)}
            >
              <tab.Icon size={14} strokeWidth={1.8} aria-hidden="true" />
              <span>{tab.label}</span>
            </button>
          ))}
        </div>

        <div className="drawer__body" ref={bodyRef}>
          {feedback ? (
            <div className="drawer-feedback" role="status">
              <CircleCheck size={15} aria-hidden="true" />
              <span>{t(feedback.zh, feedback.en)}</span>
            </div>
          ) : null}

          <div
            id={`${tabBaseId}-panel-${activeTab}`}
            className="drawer__panel-content"
            role="tabpanel"
            aria-labelledby={`${tabBaseId}-tab-${activeTab}`}
          >
            {activeTab === 'overview' ? (
              <div className="drawer-overview">
                <section
                  className={`drawer-outcome drawer-outcome--${run.state}`}
                  aria-label={t('执行结果', 'Execution result')}
                >
                  <StatusPill state={run.state} compact />
                  <div className="drawer-outcome__copy">
                    <strong>
                      {locale === 'zh'
                        ? run.result.summary
                        : run.result.summaryEn || run.result.summary}
                    </strong>
                    <span className="mono">
                      {formatElapsed(run.elapsedSeconds)} ·{' '}
                      {t(`${filesTouched} 个文件`, `${filesTouched} files`)} ·{' '}
                      {t(
                        `测试 ${run.evidence.testsPassed} 通过 / ${run.evidence.testsFailed} 失败`,
                        `${run.evidence.testsPassed} tests passed / ${run.evidence.testsFailed} failed`,
                      )}
                    </span>
                  </div>
                </section>
                {run.coordinator ? (
                  <div
                    className={`drawer-coordinator is-${run.coordinator.decision}`}
                  >
                    <Bot size={14} aria-hidden="true" />
                    <div>
                      <span className="mono-label">
                        {t('协调员决策', 'Coordinator decision')}
                      </span>
                      <p>
                        {run.coordinator.phase === 'dispatch'
                          ? t('下发前：', 'Pre-dispatch: ')
                          : t('验收前：', 'Pre-accept: ')}
                        {run.coordinator.decision === 'allow'
                          ? t('允许', 'allow')
                          : run.coordinator.decision === 'block'
                            ? t('阻止', 'block')
                            : run.coordinator.decision === 'approve'
                              ? t('通过', 'approve')
                              : run.coordinator.decision === 'rework'
                                ? t('返工', 'rework')
                                : t('待人工', 'needs human')}
                        {' · '}
                        {run.coordinator.reason}
                      </p>
                      {run.coordinator.guidance ? (
                        <p className="drawer-coordinator__guidance">
                          {run.coordinator.guidance}
                        </p>
                      ) : null}
                    </div>
                  </div>
                ) : null}
                <div className="drawer-overview__main">
                  <section
                    className="drawer-section drawer-prompt"
                    aria-labelledby={`${tabBaseId}-overview-prompt`}
                  >
                    <div className="drawer-section__head">
                      <div>
                        <span className="mono-label">
                          {t('下发提示词', 'Dispatched prompt')}
                        </span>
                        <h3 id={`${tabBaseId}-overview-prompt`}>{run.task}</h3>
                      </div>
                      <div className="drawer-prompt__actions">
                        {promptIsLong ? (
                          <button
                            type="button"
                            className="button button--ghost button--sm"
                            aria-expanded={promptExpanded}
                            onClick={() => setPromptExpanded((current) => !current)}
                          >
                            {promptExpanded
                              ? t('收起', 'Collapse')
                              : t('展开全部', 'Expand all')}
                          </button>
                        ) : null}
                        <button
                          type="button"
                          className="button button--ghost button--sm"
                          disabled={!promptText}
                          onClick={() => void handleCopyPrompt()}
                        >
                          {promptCopied
                            ? t('已复制', 'Copied')
                            : t('复制提示词', 'Copy prompt')}
                        </button>
                      </div>
                    </div>
                    {promptText ? (
                      <>
                        <pre
                          className={`drawer-prompt__body ${
                            promptExpanded ? 'is-expanded' : ''
                          }`}
                        >
                          {promptText}
                        </pre>
                        <p className="drawer-prompt__source mono">
                          {t('来源', 'Source')}: {run.worktree}/.relay/prompt.md
                        </p>
                      </>
                    ) : (
                      <p className="drawer-result-summary">
                        {t(
                          '本次运行没有记录提示词。',
                          'No prompt was recorded for this run.',
                        )}
                      </p>
                    )}
                  </section>
                  <section className="drawer-section" aria-labelledby={`${tabBaseId}-overview-summary`}>
                    <div className="drawer-section__head">
                      <div>
                        <span className="mono-label">
                          {t('执行态势', 'Execution posture')}
                        </span>
                        <h3 id={`${tabBaseId}-overview-summary`}>
                          {copy.drawer.labels.summary}
                        </h3>
                      </div>
                      <span className="drawer-status-phase">{phase}</span>
                    </div>
                    <p className="drawer-result-summary">
                      {locale === 'zh'
                        ? run.result.summary
                        : run.result.summaryEn || run.result.summary}
                    </p>

                    <dl className="drawer-evidence-stats">
                      <div>
                        <dt>{copy.drawer.labels.filesTouched}</dt>
                        <dd className="mono">{filesTouched}</dd>
                      </div>
                      <div>
                        <dt>{t('新增行', 'Insertions')}</dt>
                        <dd className="mono is-added">+{insertions}</dd>
                      </div>
                      <div>
                        <dt>{t('删除行', 'Deletions')}</dt>
                        <dd className="mono is-deleted">−{deletions}</dd>
                      </div>
                      <div>
                        <dt>{copy.drawer.labels.testsPassed}</dt>
                        <dd className="mono is-passed">{run.evidence.testsPassed}</dd>
                      </div>
                      <div>
                        <dt>{copy.drawer.labels.testsFailed}</dt>
                        <dd
                          className={`mono ${
                            run.evidence.testsFailed > 0 ? 'is-failed' : ''
                          }`}
                        >
                          {run.evidence.testsFailed}
                        </dd>
                      </div>
                      <div>
                        <dt>{copy.drawer.labels.testsSkipped}</dt>
                        <dd className="mono">{run.evidence.testsSkipped}</dd>
                      </div>
                    </dl>

                    {engineResultVisible ? (
                      <div className="drawer-engine-result">
                        <span className="mono-label">
                          {t('引擎返回', 'Engine output')}
                        </span>
                        <pre>{engineResult}</pre>
                      </div>
                    ) : null}
                  </section>

                  {run.blockedReason ? (
                    <section className="drawer-blocked" role="note">
                      <AlertTriangle size={18} aria-hidden="true" />
                      <div>
                        <span className="mono-label">
                          {copy.drawer.labels.blockedReason}
                        </span>
                        <p>
                          {locale === 'zh'
                            ? run.blockedReason
                            : run.blockedReasonEn || run.blockedReason}
                        </p>
                      </div>
                    </section>
                  ) : null}

                  <section className="drawer-section" aria-labelledby={`${tabBaseId}-recent-events`}>
                    <div className="drawer-section__head">
                      <div>
                        <span className="mono-label">
                          {t('活动脉络', 'Activity trace')}
                        </span>
                        <h3 id={`${tabBaseId}-recent-events`}>
                          {t('最近事件', 'Recent events')}
                        </h3>
                      </div>
                      <span className="chip">{run.events.length}</span>
                    </div>

                    {currentEvents.length === 0 ? (
                      <div className="empty-state drawer-empty">
                        <strong>{copy.emptyStates.events.title}</strong>
                        <p>{copy.emptyStates.events.description}</p>
                      </div>
                    ) : (
                      <ol className="drawer-recent-events">
                        {currentEvents.map((event) => (
                          <li key={event.id}>
                            <EventKindGlyph kind={event.kind} />
                            <div>
                              <div className="drawer-event-meta">
                                <time className="mono">{formatTimestamp(event.time, locale)}</time>
                                <span>{getEventKindLabel(event.kind, locale)}</span>
                              </div>
                              <strong>
                                {locale === 'zh'
                                  ? event.text
                                  : event.textEn || event.text}
                              </strong>
                              {event.detail ? (
                                <p>
                                  {locale === 'zh'
                                    ? event.detail
                                    : event.detailEn || event.detail}
                                </p>
                              ) : null}
                            </div>
                          </li>
                        ))}
                      </ol>
                    )}
                  </section>
                </div>

                <aside className="drawer-overview__side">
                  <section className="drawer-section" aria-labelledby={`${tabBaseId}-context`}>
                    <div className="drawer-section__head">
                      <div>
                        <span className="mono-label">{t('隔离与路由', 'Isolation & routing')}</span>
                        <h3 id={`${tabBaseId}-context`}>{t('运行上下文', 'Run context')}</h3>
                      </div>
                    </div>
                    <dl className="drawer-facts">
                      <div>
                        <dt>{copy.drawer.labels.mission}</dt>
                        <dd>{mission}</dd>
                      </div>
                      <div>
                        <dt>{copy.drawer.labels.project}</dt>
                        <dd>
                          {run.projectCode} · {run.projectName}
                        </dd>
                      </div>
                      <div>
                        <dt>{copy.drawer.labels.harness}</dt>
                        <dd>
                          <HarnessTag harness={run.harness} />
                        </dd>
                      </div>
                      <div className="drawer-facts__wide">
                        <dt>{t('引擎参数', 'Engine parameters')}</dt>
                        <dd className="mono">
                          {run.provider || '—'}/{run.model || '—'}
                          {run.reasoningEffort
                            ? ` · ${run.reasoningEffort}`
                            : ''}
                        </dd>
                      </div>
                      <div>
                        <dt>{copy.drawer.labels.branch}</dt>
                        <dd className="mono">{run.branch}</dd>
                      </div>
                      <div className="drawer-facts__wide">
                        <dt>{copy.drawer.labels.worktree}</dt>
                        <dd className="mono">{run.worktree}</dd>
                      </div>
                      <div>
                        <dt>{copy.drawer.labels.startedAt}</dt>
                        <dd className="mono">{startedAt}</dd>
                      </div>
                      <div>
                        <dt>{copy.drawer.labels.stepProgress}</dt>
                        <dd className="mono">
                          {stepCounts.done} / {stepCounts.total}
                        </dd>
                      </div>
                      <div className="drawer-facts__wide">
                        <dt>{copy.drawer.labels.activeStep}</dt>
                        <dd>
                          {activeStep ??
                            (stepCounts.done === stepCounts.total
                              ? t('全部步骤完成', 'All steps complete')
                              : t('等待下一步', 'Waiting for the next step'))}
                        </dd>
                      </div>
                    </dl>
                  </section>

                  <section className="drawer-section" aria-labelledby={`${tabBaseId}-capabilities`}>
                    <div className="drawer-section__head">
                      <div>
                        <span className="mono-label">
                          {t('引擎协议', 'Harness protocol')}
                        </span>
                        <h3 id={`${tabBaseId}-capabilities`}>
                          {copy.drawer.labels.capabilities}
                        </h3>
                      </div>
                    </div>
                    <div className="drawer-capability-list">
                      {run.capabilities.map((capability) => (
                        <span className="chip chip--mint" key={capability}>
                          {getCapabilityLabel(capability, locale)}
                        </span>
                      ))}
                    </div>
                  </section>

                  <section className="drawer-section drawer-commit-card" aria-labelledby={`${tabBaseId}-commit`}>
                    <div className="drawer-section__head">
                      <div>
                        <span className="mono-label">
                          {t('检查点', 'Checkpoint')}
                        </span>
                        <h3 id={`${tabBaseId}-commit`}>{copy.drawer.labels.commit}</h3>
                      </div>
                      <GitCommitHorizontal size={17} aria-hidden="true" />
                    </div>
                    <span className="drawer-commit-card__sha mono">
                      {run.evidence.commit.sha}
                    </span>
                    <strong>
                      {locale === 'zh'
                        ? run.evidence.commit.message
                        : run.evidence.commit.messageEn ||
                          run.evidence.commit.message}
                    </strong>
                    <span className="mono">{formatTimestamp(run.evidence.commit.time, locale)}</span>
                  </section>
                </aside>
              </div>
            ) : null}

            {activeTab === 'steps' ? (
              <section className="drawer-steps" aria-labelledby={`${tabBaseId}-steps-title`}>
                <div className="drawer-pane-heading">
                  <div>
                    <span className="mono-label">
                      {t('证据驱动进度', 'Evidence-backed progress')}
                    </span>
                    <h3 id={`${tabBaseId}-steps-title`}>
                      {copy.drawer.labels.stepProgress}
                    </h3>
                    <p>
                      {t(
                        '每一步仅在工具结果与检查点证据落盘后变更状态。',
                        'Each state changes only after tool results and checkpoint evidence are recorded.',
                      )}
                    </p>
                  </div>
                  <div className="drawer-step-total">
                    <span>{copy.drawer.labels.stepsCompleted}</span>
                    <strong className="mono">
                      {stepCounts.done} / {stepCounts.total}
                    </strong>
                    <StepMeter steps={run.steps} />
                  </div>
                </div>

                <ol className="drawer-timeline">
                  {run.steps.map((step, index) => {
                    const stepLabel =
                      locale === 'zh' ? step.label : step.labelEn || step.label
                    const stepSummary =
                      locale === 'zh'
                        ? step.summary
                        : step.summaryEn || step.summary

                    return (
                      <li
                        className={`drawer-timeline__step is-${step.state}`}
                        key={step.id}
                      >
                        <div className="drawer-timeline__marker" aria-hidden="true">
                          <span>{index + 1}</span>
                        </div>
                        <div className="drawer-timeline__card">
                          {step.state === 'active' ? (
                            <span className="drawer-timeline__scan" aria-hidden="true" />
                          ) : null}
                          <header className="drawer-timeline__head">
                            <div>
                              <span className="drawer-step-state">
                                {getStepStateLabel(step.state, locale)}
                              </span>
                              <h4>{stepLabel}</h4>
                            </div>
                            <span className="drawer-step-duration mono">
                              <Clock3 size={12} aria-hidden="true" />
                              {step.duration}
                            </span>
                          </header>
                          <p>{stepSummary}</p>
                          <footer className="drawer-timeline__meta">
                            <span>
                              {copy.drawer.labels.toolCalls}
                              <strong className="mono">{step.toolCalls}</strong>
                            </span>
                            <span>
                              {copy.drawer.labels.duration}
                              <strong className="mono">{step.duration}</strong>
                            </span>
                          </footer>
                        </div>
                      </li>
                    )
                  })}
                </ol>
              </section>
            ) : null}

            {activeTab === 'results' ? (
              <div className="drawer-results">
                <div className="drawer-results__lead">
                  <section className="drawer-section result-summary-card" aria-labelledby={`${tabBaseId}-result-summary`}>
                    <span className="mono-label">{t('结论', 'Verdict')}</span>
                    <h3 id={`${tabBaseId}-result-summary`}>
                      {copy.drawer.labels.summary}
                    </h3>
                    <p>
                      {locale === 'zh'
                        ? run.result.summary
                        : run.result.summaryEn || run.result.summary}
                    </p>
                  </section>
                  <section className="drawer-section result-summary-card" aria-labelledby={`${tabBaseId}-contract-impact`}>
                    <span className="mono-label">{t('契约边界', 'Contract boundary')}</span>
                    <h3 id={`${tabBaseId}-contract-impact`}>
                      {copy.drawer.labels.contractImpact}
                    </h3>
                    <p>
                      {locale === 'zh'
                        ? run.result.contractImpact
                        : run.result.contractImpactEn ||
                          run.result.contractImpact}
                    </p>
                  </section>
                </div>

                <section className="drawer-section drawer-cross-review" aria-labelledby={`${tabBaseId}-cross-review`}>
                  <div className="drawer-section__head">
                    <div>
                      <span className="mono-label">
                        {t('异构审查', 'Heterogeneous review')}
                      </span>
                      <h3 id={`${tabBaseId}-cross-review`}>
                        {copy.drawer.labels.crossReview}
                      </h3>
                    </div>
                    <span
                      className={`result-review-state is-${run.result.crossReview.state}`}
                    >
                      {getCrossReviewLabel(run.result.crossReview.state, locale)}
                    </span>
                  </div>
                  <div className="drawer-cross-review__meta">
                    <div>
                      <span>{copy.drawer.labels.reviewer}</span>
                      <HarnessTag harness={run.result.crossReview.reviewer} />
                    </div>
                    <div>
                      <span>{copy.drawer.labels.harness}</span>
                      <HarnessTag harness={run.harness} />
                    </div>
                    <div>
                      <span>{copy.drawer.labels.updatedAt}</span>
                      <strong className="mono">
                        {run.result.crossReview.updatedAt}
                      </strong>
                    </div>
                  </div>
                  <p className="drawer-cross-review__note">
                    {locale === 'zh'
                      ? run.result.crossReview.note
                      : run.result.crossReview.noteEn ||
                        run.result.crossReview.note}
                  </p>
                  {canRequestReview ? (
                    <div className="drawer-cross-review__actions">
                      {(alternateHarnesses.length > 0
                        ? alternateHarnesses
                        : [undefined]
                      ).map((harness) => (
                        <button
                          key={harness ?? 'auto'}
                          type="button"
                          className="button button--ghost button--sm"
                          disabled={reviewInFlight}
                          onClick={() => handleAdversarialReview(harness)}
                        >
                          {reviewBusy !== null &&
                          reviewBusy === (harness ?? 'pending') ? (
                            <RefreshCw size={12} className="spin" />
                          ) : (
                            <ShieldAlert size={12} />
                          )}
                          {harness
                            ? t(
                                `由 ${harness} 对抗审查`,
                                `Adversarial review by ${harness}`,
                              )
                            : t('发起对抗审查', 'Request adversarial review')}
                        </button>
                      ))}
                    </div>
                  ) : null}
                  {reviewFeedback ? (
                    <p className="drawer-cross-review__note">
                      {locale === 'zh' ? reviewFeedback.zh : reviewFeedback.en}
                    </p>
                  ) : null}
                </section>

                <section className="drawer-section" aria-labelledby={`${tabBaseId}-acceptance`}>
                  <div className="drawer-section__head">
                    <div>
                      <span className="mono-label">
                        {t('放行条件', 'Release conditions')}
                      </span>
                      <h3 id={`${tabBaseId}-acceptance`}>
                        {copy.drawer.labels.acceptanceChecks}
                      </h3>
                    </div>
                    <span className="mono-label">
                      {run.result.acceptanceChecks.length}
                    </span>
                  </div>
                  <ul className="result-checklist">
                    {run.result.acceptanceChecks.map((check) => (
                      <li className={`is-${check.state}`} key={check.id}>
                        <span className="result-checklist__icon">
                          <AcceptanceGlyph state={check.state} />
                        </span>
                        <div>
                          <div className="result-checklist__title">
                            <strong>
                              {locale === 'zh'
                                ? check.label
                                : check.labelEn || check.label}
                            </strong>
                            <span>
                              {getAcceptanceCheckStateLabel(check.state, locale)}
                            </span>
                          </div>
                          <p>
                            {locale === 'zh'
                              ? check.note
                              : check.noteEn || check.note}
                          </p>
                        </div>
                      </li>
                    ))}
                  </ul>
                </section>

                <section className="drawer-section" aria-labelledby={`${tabBaseId}-tests`}>
                  <div className="drawer-section__head result-test-heading">
                    <div>
                      <span className="mono-label">
                        {t('验证矩阵', 'Verification matrix')}
                      </span>
                      <h3 id={`${tabBaseId}-tests`}>
                        {copy.drawer.labels.testSuite}
                      </h3>
                    </div>
                    <div className="result-test-summary">
                      <span className="is-passed">
                        {copy.drawer.labels.testsPassed}{' '}
                        <strong className="mono">{run.evidence.testsPassed}</strong>
                      </span>
                      <span className={run.evidence.testsFailed > 0 ? 'is-failed' : ''}>
                        {copy.drawer.labels.testsFailed}{' '}
                        <strong className="mono">{run.evidence.testsFailed}</strong>
                      </span>
                      <span>
                        {copy.drawer.labels.testsSkipped}{' '}
                        <strong className="mono">{run.evidence.testsSkipped}</strong>
                      </span>
                      <span>
                        {t('总计', 'Total')}{' '}
                        <strong className="mono">{testTotal}</strong>
                      </span>
                    </div>
                  </div>

                  {run.result.testCases.length === 0 ? (
                    <div className="empty-state drawer-empty">
                      <strong>{copy.emptyStates.testCases.title}</strong>
                      <p>{copy.emptyStates.testCases.description}</p>
                    </div>
                  ) : (
                    <div className="result-test-table-scroll">
                      <table className="result-test-table">
                        <thead>
                          <tr>
                            <th scope="col">{t('用例', 'Test case')}</th>
                            <th scope="col">{t('套件', 'Suite')}</th>
                            <th scope="col">{copy.drawer.labels.duration}</th>
                            <th scope="col">{copy.runs.columns.state}</th>
                          </tr>
                        </thead>
                        <tbody>
                          {run.result.testCases.map((testCase) => (
                            <tr key={testCase.id}>
                              <td>
                                <span className="result-test-name">
                                  {testCase.name}
                                </span>
                                {testCase.errorTrace ? (
                                  <Collapsible
                                    className="result-error-trace"
                                    summary={t('查看失败堆栈', 'Show failure trace')}
                                  >
                                    <pre>{testCase.errorTrace}</pre>
                                  </Collapsible>
                                ) : null}
                              </td>
                              <td className="mono">{testCase.suite}</td>
                              <td className="mono">
                                {testCase.durationMs > 0
                                  ? `${testCase.durationMs} ms`
                                  : '—'}
                              </td>
                              <td>
                                <span
                                  className={`result-test-status is-${testCase.status}`}
                                >
                                  {getTestCaseStatusLabel(
                                    testCase.status,
                                    locale,
                                  )}
                                </span>
                              </td>
                            </tr>
                          ))}
                        </tbody>
                      </table>
                    </div>
                  )}
                </section>
              </div>
            ) : null}

            {activeTab === 'diff' ? (
              <section className="drawer-diff" aria-labelledby={`${tabBaseId}-diff-title`}>
                <div className="drawer-pane-heading">
                  <div>
                    <span className="mono-label">
                      {t('文件级证据', 'File-level evidence')}
                    </span>
                    <h3 id={`${tabBaseId}-diff-title`}>
                      {copy.drawer.labels.unifiedDiff}
                    </h3>
                    <p>
                      {t(
                        '左侧选择文件，右侧按行查看新增、删除与上下文。',
                        'Select a file on the left and inspect additions, deletions, and context by line on the right.',
                      )}
                    </p>
                  </div>
                  <span className="chip">
                    {diffFiles.length} {t('个文件', 'files')}
                  </span>
                </div>

                {diffFiles.length === 0 ? (
                  <div className="empty-state drawer-empty drawer-diff-empty">
                    <strong>{copy.emptyStates.diffFiles.title}</strong>
                    <p>{copy.emptyStates.diffFiles.description}</p>
                  </div>
                ) : (
                  <div className="drawer-diff__layout">
                    <aside
                      className="drawer-diff__files"
                      aria-label={copy.drawer.labels.diffFiles}
                    >
                      <div className="drawer-diff__files-head">
                        <span className="mono-label">
                          {copy.drawer.labels.diffFiles}
                        </span>
                        <span className="mono">
                          {diffFiles.length}
                        </span>
                      </div>
                      <ul>
                        {diffFiles.map((file) => (
                          <li key={file.path}>
                            <button
                              type="button"
                              className={`drawer-diff-file ${
                                selectedDiff?.path === file.path ? 'is-selected' : ''
                              }`}
                              onClick={() => setSelectedDiffPath(file.path)}
                              aria-pressed={selectedDiff?.path === file.path}
                            >
                              <span
                                className={`drawer-diff-status is-${file.status}`}
                              >
                                {diffStatusLabel(file.status, t)}
                              </span>
                              <span className="drawer-diff-file__path mono">
                                {file.path}
                              </span>
                              <span className="drawer-diff-file__counts mono">
                                <span className="is-added">+{file.additions}</span>
                                <span className="is-deleted">−{file.deletions}</span>
                              </span>
                            </button>
                          </li>
                        ))}
                      </ul>
                    </aside>

                    <div className="drawer-diff__view">
                      {selectedDiff ? (
                        <>
                          <header className="drawer-diff__view-head">
                            <span className="mono">{selectedDiff.path}</span>
                            <span className="drawer-diff__view-counts mono">
                              <span className="is-added">
                                +{selectedDiff.additions}
                              </span>
                              <span className="is-deleted">
                                −{selectedDiff.deletions}
                              </span>
                            </span>
                          </header>
                          <div className="drawer-diff__scroller">
                            <UnifiedDiff
                              content={selectedDiff.hunks}
                              ariaLabel={`${copy.drawer.labels.unifiedDiff}: ${selectedDiff.path}`}
                            />
                          </div>
                        </>
                      ) : null}
                    </div>
                  </div>
                )}
              </section>
            ) : null}

            {activeTab === 'artifacts' ? (
              <section className="drawer-artifacts" aria-labelledby={`${tabBaseId}-artifacts-title`}>
                <div className="drawer-pane-heading">
                  <div>
                    <span className="mono-label">
                      {t('可审计交付', 'Auditable outputs')}
                    </span>
                    <h3 id={`${tabBaseId}-artifacts-title`}>
                      {copy.drawer.labels.artifacts}
                    </h3>
                    <p>
                      {t(
                        '补丁、报告、契约、胶囊与清单均绑定当前运行节点。',
                        'Patches, reports, contracts, capsules, and manifests are bound to this run.',
                      )}
                    </p>
                  </div>
                  <span className="chip">
                    {run.evidence.artifacts.length} {t('件', 'items')}
                  </span>
                </div>

                {run.evidence.artifacts.length === 0 ? (
                  <div className="empty-state drawer-empty">
                    <strong>{copy.emptyStates.artifacts.title}</strong>
                    <p>{copy.emptyStates.artifacts.description}</p>
                  </div>
                ) : (
                  <div className="drawer-artifacts__layout">
                    <div
                      className="drawer-artifact-list"
                      aria-label={copy.drawer.labels.artifacts}
                    >
                      {run.evidence.artifacts.map((artifact) => (
                        <button
                          type="button"
                          className={`drawer-artifact-item ${
                            selectedArtifact?.id === artifact.id
                              ? 'is-selected'
                              : ''
                          }`}
                          key={artifact.id}
                          onClick={() => setSelectedArtifactId(artifact.id)}
                          aria-pressed={selectedArtifact?.id === artifact.id}
                        >
                          <ArtifactKindGlyph kind={artifact.kind} size={16} />
                          <span className="drawer-artifact-item__body">
                            <span className="drawer-artifact-item__top">
                              <strong>{artifact.name}</strong>
                              <span className="mono">{artifact.size}</span>
                            </span>
                            <span className="drawer-artifact-item__meta mono">
                              {getArtifactKindLabel(artifact.kind, locale)} ·{' '}
                              {formatTimestamp(artifact.createdAt, locale)}
                            </span>
                            <span className="drawer-artifact-item__checksum mono">
                              {artifact.checksum}
                            </span>
                          </span>
                        </button>
                      ))}
                    </div>
                    <div className="drawer-artifact-preview">
                      <ArtifactPreview
                        artifact={selectedArtifact}
                        run={run}
                        compact
                      />
                    </div>
                  </div>
                )}
              </section>
            ) : null}

            {activeTab === 'activity' ? (
              <section className="drawer-activity" aria-labelledby={`${tabBaseId}-activity-title`}>
                <div className="drawer-pane-heading">
                  <div>
                    <span className="mono-label">
                      {t('审计追踪', 'Audit trail')}
                    </span>
                    <h3 id={`${tabBaseId}-activity-title`}>
                      {copy.drawer.tabs.activity}
                    </h3>
                    <p>
                      {t(
                        '结构化事件按最新优先排列；原始 PTY 日志保留终端行序。',
                        'Structured events are newest first; raw PTY logs retain terminal line order.',
                      )}
                    </p>
                  </div>
                  <div className="segmented" role="group" aria-label={t('日志视图', 'Log view')}>
                    <button
                      type="button"
                      className={activityView === 'events' ? 'is-active' : ''}
                      onClick={() => setActivityView('events')}
                      aria-pressed={activityView === 'events'}
                    >
                      {t('结构化事件', 'Events')}
                    </button>
                    <button
                      type="button"
                      className={activityView === 'logs' ? 'is-active' : ''}
                      onClick={() => setActivityView('logs')}
                      aria-pressed={activityView === 'logs'}
                    >
                      {copy.drawer.labels.rawLogs}
                    </button>
                  </div>
                </div>

                {activityView === 'events' ? (
                  run.events.length === 0 ? (
                    <div className="empty-state drawer-empty">
                      <strong>{copy.emptyStates.events.title}</strong>
                      <p>{copy.emptyStates.events.description}</p>
                    </div>
                  ) : (
                    <ol className="drawer-event-timeline">
                      {[...run.events].reverse().map((event) => (
                        <li className="drawer-event" key={event.id}>
                          <div className="drawer-event__rail">
                            <EventKindGlyph kind={event.kind} />
                            <span className="drawer-event__line" aria-hidden="true" />
                          </div>
                          <div className="drawer-event__body">
                            <div className="drawer-event__meta">
                              <time className="mono">{formatTimestamp(event.time, locale)}</time>
                              <span
                                className={`drawer-event__kind is-${event.kind}`}
                              >
                                {getEventKindLabel(event.kind, locale)}
                              </span>
                              {event.tool ? (
                                <span className="drawer-event__tool mono">
                                  {event.tool}
                                </span>
                              ) : null}
                            </div>
                            <strong>
                              {locale === 'zh'
                                ? event.text
                                : event.textEn || event.text}
                            </strong>
                            {event.detail ? (
                              <p>
                                {locale === 'zh'
                                  ? event.detail
                                  : event.detailEn || event.detail}
                              </p>
                            ) : null}
                          </div>
                        </li>
                      ))}
                    </ol>
                  )
                ) : displayLogs.length === 0 && logsLoading ? (
                  <div className="empty-state drawer-empty">
                    <strong>{t('正在接入实时日志…', 'Attaching live logs…')}</strong>
                    <p>
                      {t(
                        '正在读取运行日志并订阅增量输出。',
                        'Loading run logs and subscribing to incremental output.',
                      )}
                    </p>
                  </div>
                ) : displayLogs.length === 0 && logsError ? (
                  <div className="empty-state drawer-empty">
                    <strong>{t('日志加载失败', 'Log loading failed')}</strong>
                    <p>{locale === 'zh' ? logsError.zh : logsError.en}</p>
                  </div>
                ) : displayLogs.length === 0 ? (
                  <div className="empty-state drawer-empty">
                    <strong>{copy.emptyStates.rawLogs.title}</strong>
                    <p>{copy.emptyStates.rawLogs.description}</p>
                  </div>
                ) : (
                  <div className="drawer-raw-logs">
                    <div className="drawer-raw-logs__head">
                      <span className="mono-label">
                        {copy.drawer.labels.rawLogs}
                      </span>
                      <span className="drawer-raw-logs__meta">
                        {isLive ? (
                          <span className="live-chip">
                            <span className="live-dot" aria-hidden="true" />
                            {t('实时', 'live')}
                          </span>
                        ) : null}
                        {logsLoading ? (
                          <span className="mono">{t('同步中…', 'syncing…')}</span>
                        ) : null}
                        <span className="mono">
                          {displayLogs.length} {t('行', 'lines')}
                        </span>
                      </span>
                    </div>
                    <ol ref={logScrollRef}>
                      {displayLogs.map((line, index) => (
                        <li key={`${index}-${line}`}>
                          <span
                            className="drawer-raw-logs__number"
                            aria-hidden="true"
                          >
                            {index + 1}
                          </span>
                          <code>{line || ' '}</code>
                        </li>
                      ))}
                    </ol>
                    {logsError ? (
                      <p className="drawer-raw-logs__error" role="status">
                        {locale === 'zh' ? logsError.zh : logsError.en}
                      </p>
                    ) : null}
                  </div>
                )}
              </section>
            ) : null}

            {activeTab === 'controls' ? (
              <section className="drawer-controls" aria-labelledby={`${tabBaseId}-controls-title`}>
                <div className="drawer-pane-heading">
                  <div>
                    <span className="mono-label">
                      {t('人工监督', 'Human oversight')}
                    </span>
                    <h3 id={`${tabBaseId}-controls-title`}>
                      {copy.drawer.tabs.controls}
                    </h3>
                    <p>
                      {t(
                        '不可用的操作会保留原因；所有干预写入可审计事件记录。',
                        'Unavailable actions stay visible with a reason; every intervention is auditable.',
                      )}
                    </p>
                  </div>
                </div>

                <div className="drawer-controls__grid">
                  <section
                    className={`drawer-control drawer-control--guide ${
                      canGuide ? '' : 'is-unavailable'
                    }`}
                  >
                    <div className="drawer-control__head">
                      <div>
                        <span className="mono-label">{t('注入信号', 'Inject signal')}</span>
                        <h4>{copy.drawer.controls.guideTitle}</h4>
                        <p id={guideNoteId}>
                          {guideReason ?? copy.drawer.controls.guideHint}
                        </p>
                      </div>
                      <Radio size={18} aria-hidden="true" />
                    </div>
                    <form className="drawer-guide-form" onSubmit={handleGuide}>
                      <label htmlFor={`${tabBaseId}-guide-message`}>
                        {t('引导内容', 'Guidance message')}
                      </label>
                      <textarea
                        id={`${tabBaseId}-guide-message`}
                        className="textarea"
                        value={message}
                        onChange={(event) => setMessage(event.target.value)}
                        placeholder={copy.drawer.controls.guidePlaceholder}
                        rows={4}
                        disabled={!canGuide}
                        aria-describedby={guideNoteId}
                      />
                      <div className="drawer-guide-form__actions">
                        <span className="field-hint">
                          {canGuide
                            ? copy.drawer.controls.guideHint
                            : t('当前状态不可注入引导。', 'Guidance is unavailable for this run.')}
                        </span>
                        <button
                          type="submit"
                          className="button button--primary"
                          disabled={!canGuide || !message.trim()}
                          aria-describedby={guideNoteId}
                        >
                          <Send size={14} aria-hidden="true" />
                          {copy.actions.sendGuidance}
                        </button>
                      </div>
                    </form>
                  </section>

                  <section
                    className={`drawer-control ${canPause ? '' : 'is-unavailable'}`}
                  >
                    <div className="drawer-control__head">
                      <div>
                        <span className="mono-label">{t('执行挂起', 'Execution hold')}</span>
                        <h4>{copy.drawer.controls.pauseTitle}</h4>
                        <p id={pauseNoteId}>
                          {pauseReason ?? copy.drawer.controls.pauseHint}
                        </p>
                      </div>
                      {run.state === 'paused' ? (
                        <Play size={18} aria-hidden="true" />
                      ) : (
                        <Pause size={18} aria-hidden="true" />
                      )}
                    </div>
                    <button
                      type="button"
                      className="button button--secondary"
                      onClick={handlePause}
                      disabled={!canPause}
                      aria-describedby={pauseNoteId}
                    >
                      {run.state === 'paused' ? (
                        <Play size={15} aria-hidden="true" />
                      ) : (
                        <Pause size={15} aria-hidden="true" />
                      )}
                      {run.state === 'paused'
                        ? copy.actions.resume
                        : copy.actions.pause}
                    </button>
                  </section>

                  <section
                    className={`drawer-control ${canRetry ? '' : 'is-unavailable'}`}
                  >
                    <div className="drawer-control__head">
                      <div>
                        <span className="mono-label">{t('新尝试', 'Fresh attempt')}</span>
                        <h4>{copy.drawer.controls.retryTitle}</h4>
                        <p id={retryNoteId}>
                          {retryReason ?? copy.drawer.controls.retryHint}
                        </p>
                      </div>
                      <RefreshCw size={18} aria-hidden="true" />
                    </div>
                    <button
                      type="button"
                      className="button button--secondary"
                      onClick={handleRetry}
                      disabled={!canRetry}
                      aria-describedby={retryNoteId}
                    >
                      <RefreshCw size={15} aria-hidden="true" />
                      {copy.actions.retry}
                    </button>
                  </section>

                  <section
                    className={`drawer-control ${canReassign ? '' : 'is-unavailable'}`}
                  >
                    <div className="drawer-control__head">
                      <div>
                        <span className="mono-label">{t('引擎交接', 'Harness handoff')}</span>
                        <h4>{copy.drawer.controls.reassignTitle}</h4>
                        <p id={reassignNoteId}>
                          {reassignReason ?? copy.drawer.controls.reassignHint}
                        </p>
                      </div>
                      <UserCog size={18} aria-hidden="true" />
                    </div>
                    <div className="drawer-reassign-form">
                      <Picker
                        id={`${tabBaseId}-harness`}
                        value={reassignHarness}
                        onChange={(next) => setReassignHarness(next as Harness)}
                        options={alternateHarnesses.map((harness) => ({
                          value: harness,
                          label: harness,
                        }))}
                        ariaLabel={copy.drawer.labels.harness}
                        disabled={!canReassign}
                      />
                      <button
                        type="button"
                        className="button button--secondary"
                        onClick={handleReassign}
                        disabled={
                          !canReassign ||
                          !alternateHarnesses.includes(reassignHarness)
                        }
                        aria-describedby={reassignNoteId}
                      >
                        {copy.actions.reassign}
                      </button>
                    </div>
                  </section>

                  <section
                    className={`drawer-control ${canAcceptEvidence ? '' : 'is-unavailable'}`}
                  >
                    <div className="drawer-control__head">
                      <div>
                        <span className="mono-label">{t('放行证据', 'Release evidence')}</span>
                        <h4>{copy.drawer.controls.acceptTitle}</h4>
                        <p id={evidenceNoteId}>
                          {evidenceReason ?? copy.drawer.controls.acceptHint}
                        </p>
                      </div>
                      <BadgeCheck size={18} aria-hidden="true" />
                    </div>
                    <div className="drawer-evidence-gate">
                      <span>
                        <strong className="mono">{run.evidence.testsPassed}</strong>{' '}
                        {copy.drawer.labels.testsPassed}
                      </span>
                      <span className={run.evidence.testsFailed > 0 ? 'is-failed' : ''}>
                        <strong className="mono">{run.evidence.testsFailed}</strong>{' '}
                        {copy.drawer.labels.testsFailed}
                      </span>
                      <span className="mono">{run.evidence.commit.sha}</span>
                    </div>
                    <button
                      type="button"
                      className="button button--primary"
                      onClick={handleAcceptEvidence}
                      disabled={!canAcceptEvidence}
                      aria-describedby={evidenceNoteId}
                    >
                      <BadgeCheck size={15} aria-hidden="true" />
                      {copy.actions.acceptEvidence}
                    </button>
                  </section>

                  <section
                    className={`drawer-control drawer-control--danger ${
                      canCancel ? '' : 'is-unavailable'
                    }`}
                  >
                    <div className="drawer-control__head">
                      <div>
                        <span className="mono-label">{t('停止与释放', 'Stop & release')}</span>
                        <h4>{copy.drawer.controls.cancelTitle}</h4>
                        <p id={cancelNoteId}>
                          {cancelReason ?? copy.drawer.controls.cancelConfirmBody}
                        </p>
                      </div>
                      <Square size={17} aria-hidden="true" />
                    </div>

                    {confirmingCancel ? (
                      <div
                        className="drawer-cancel-confirm"
                        role="group"
                        aria-labelledby={confirmTitleId}
                      >
                        <p id={confirmTitleId}>
                          {copy.drawer.controls.cancelConfirmTitle}
                        </p>
                        <span>{copy.drawer.controls.cancelConfirmBody}</span>
                        <div className="drawer-cancel-confirm__actions">
                          <button
                            ref={keepRunRef}
                            type="button"
                            className="button button--ghost"
                            onClick={() => setConfirmingCancel(false)}
                          >
                            {copy.actions.keepRunning}
                          </button>
                          <button
                            type="button"
                            className="button button--danger"
                            onClick={handleCancel}
                          >
                            {copy.actions.confirmCancel}
                          </button>
                        </div>
                      </div>
                    ) : (
                      <button
                        type="button"
                        className="button button--danger"
                        onClick={() => setConfirmingCancel(true)}
                        disabled={!canCancel}
                        aria-describedby={cancelNoteId}
                      >
                        <Square size={14} aria-hidden="true" />
                        {copy.actions.cancel}
                      </button>
                    )}
                  </section>
                </div>
              </section>
            ) : null}
          </div>

          {tabDefinitions
            .filter((tab) => tab.id !== activeTab)
            .map((tab) => (
              <div
                id={`${tabBaseId}-panel-${tab.id}`}
                role="tabpanel"
                aria-labelledby={`${tabBaseId}-tab-${tab.id}`}
                hidden
                key={tab.id}
              />
            ))}
        </div>
      </section>
    </dialog>
  )
}
