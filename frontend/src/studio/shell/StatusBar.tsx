import { useMemo } from 'react'
import { Cpu, Folder, GitBranch, Inbox, Moon, Shield, Sun } from 'lucide-react'
import { useModelCatalog, useStudio, useStudioActions } from '../store'
import { isDraftKey, type StudioFontScale } from '../types'
import {
  describeTargetSource,
  effectiveRouteFor,
  OPENCODE_GO_SOURCE_LABEL,
  pickPreferredTarget,
  resolveTargetSelection,
  restoredConversationTurn,
  targetAvailabilityInfo,
} from '../conversation/helpers'
import { collectPending, pendingTotal } from './pending'
import { modLabel } from './utils'

const STUDIO_VERSION = '0.2.0'

const FONT_SCALE_ORDER: StudioFontScale[] = ['compact', 'standard', 'large']
const FONT_SCALE_LABEL: Record<StudioFontScale, string> = {
  compact: '小',
  standard: '标准',
  large: '大',
}

export default function StatusBar() {
  const activeTab = useStudio((state) => state.activeTab)
  const projections = useStudio((state) => state.projections)
  const conversations = useStudio((state) => state.conversations)
  const drafts = useStudio((state) => state.drafts)
  const projects = useStudio((state) => state.projects)
  const targets = useStudio((state) => state.targets)
  const online = useStudio((state) => state.online)
  const theme = useStudio((state) => state.theme)
  const fontScale = useStudio((state) => state.fontScale)
  const pendingToolCalls = useStudio((state) => state.pendingToolCalls)
  const actions = useStudioActions()
  const modelCatalog = useModelCatalog()

  const pendingCount = useMemo(
    () =>
      pendingTotal(collectPending(projections, conversations), pendingToolCalls.length),
    [projections, conversations, pendingToolCalls],
  )

  const projection = activeTab && !isDraftKey(activeTab) ? projections[activeTab] ?? null : null
  const draft = activeTab && isDraftKey(activeTab) ? drafts[activeTab] ?? null : null
  const activeDraft = activeTab ? drafts[activeTab] ?? null : null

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

  const modelSource = useMemo(() => {
    if (activeDraft) {
      const activeIsDraft = Boolean(activeTab && isDraftKey(activeTab))
      const resolved = resolveTargetSelection({
        targets,
        catalog: modelCatalog,
        draft: activeDraft,
        projection: activeIsDraft ? null : projection,
        isDraft: activeIsDraft,
      })
      const restored =
        !activeIsDraft && projection ? restoredConversationTurn(projection) : null
      const availability = targetAvailabilityInfo(resolved.target)
      const route = effectiveRouteFor(resolved.target, activeDraft.route)
      return {
        ...describeTargetSource(
          resolved.target,
          modelCatalog,
          activeDraft.modelId ?? restored?.modelId ?? null,
          route,
        ),
        displayTargetName: resolved.target?.name ?? restored?.name ?? null,
        taskUnavailable: availability.unavailable && route === 'task',
        unavailableReason: availability.reason,
      }
    }
    if (!projection) return null
    const restored = restoredConversationTurn(projection)
    if (restored.targetKey) {
      const resolved = resolveTargetSelection({
        targets,
        catalog: modelCatalog,
        draft: null,
        projection,
        isDraft: false,
      })
      const availability = targetAvailabilityInfo(resolved.target)
      return {
        ...describeTargetSource(
          resolved.target,
          modelCatalog,
          restored.modelId ?? null,
          restored.route,
        ),
        displayTargetName: resolved.target?.name ?? restored.name ?? null,
        taskUnavailable:
          availability.unavailable && (restored.route === 'task' || restored.route === null),
        unavailableReason: availability.reason,
      }
    }
    const target = pickPreferredTarget(targets, modelCatalog)
    return {
      ...describeTargetSource(target, modelCatalog, null, 'reply'),
      displayTargetName: target?.name ?? null,
      taskUnavailable: false,
      unavailableReason: '',
    }
  }, [activeDraft, activeTab, modelCatalog, projection, targets])

  // Real generation usage (prototype Catalog.status reads the last turn's
  // model/TPS/context/cache; here the equivalent projection values are shown).
  const metrics = useMemo(() => {
    const activeGeneration = projection?.studio?.activeGeneration ?? null
    const latestGeneration = projection?.studio?.latestGeneration ?? null
    const generation = activeGeneration ?? latestGeneration
    const hasUsageValues = (candidate: typeof activeGeneration) =>
      Boolean(
        candidate?.usage &&
          (candidate.usage.inputTokens != null ||
            candidate.usage.outputTokens != null ||
            candidate.usage.cachedInputTokens != null ||
            candidate.usage.generationMs != null),
      )
    const usage =
      (hasUsageValues(activeGeneration) ? activeGeneration?.usage : null) ??
      (hasUsageValues(latestGeneration) ? latestGeneration?.usage : null) ??
      null
    const errorMessage =
      activeGeneration?.error?.message ?? latestGeneration?.error?.message ?? ''
    const generationState = generation?.state ?? null
    const input = usage?.inputTokens ?? null
    const output = usage?.outputTokens ?? null
    const cached = usage?.cachedInputTokens ?? null
    const ms = usage?.generationMs ?? null
    const contextWindow = usage?.contextWindow ?? null
    const tps =
      output != null && output > 0 && ms != null && ms > 0 ? (output / (ms / 1000)).toFixed(1) : '—'
    const usagePercent =
      input != null && input > 0 && contextWindow != null && contextWindow > 0
        ? `${Math.min(100, Math.round((input / contextWindow) * 100))}%`
        : '—'
    const cachePercent =
      cached != null && input != null && input > 0 ? `${Math.min(100, Math.round((cached / input) * 100))}%` : '—'
    const sourceLabel =
      usage?.source === 'provider' ? '供应商' : usage?.source === 'estimate' ? '估算' : errorMessage ? '生成失败' : '暂无指标'
    const stateNote =
      generationState === 'queued'
        ? '排队中'
        : generationState === 'streaming'
          ? '生成中'
          : generationState === 'stopping'
            ? '正在停止'
            : ''
    const summary = `${tps} TPS · 上下文 ${usagePercent} · 缓存命中率 ${cachePercent} · ${sourceLabel}`
    const detail = usage
      ? [
          `来源：${usage.source === 'provider' ? '供应商' : usage.source === 'estimate' ? '估算' : '未知'}`,
          stateNote,
          input != null ? `输入 ${input} tokens` : '',
          output != null ? `输出 ${output} tokens` : '',
          cached != null ? `缓存命中 ${cached} tokens` : '',
          ms != null ? `耗时 ${Math.round(ms)} ms` : '',
          contextWindow != null ? `上下文窗口 ${contextWindow}` : '',
          errorMessage ? `错误：${errorMessage}` : '',
        ]
          .filter(Boolean)
          .join(' · ')
      : errorMessage
        ? `生成失败：${errorMessage}`
        : '当前会话尚无生成记录；产生回复后这里会显示真实用量。'
    return {
      tps,
      usagePercent,
      cachePercent,
      sourceLabel,
      summary,
      detail,
      hasUsage: Boolean(usage),
      errorMessage,
      stateNote,
    }
  }, [projection])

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
        {modelSource ? (
          <span
            className="local-note scope studio-model-source"
            data-source={
              modelSource.unavailable
                ? 'unavailable'
                : modelSource.isDemo
                  ? 'demo'
                  : modelSource.isOpenCodeGo
                    ? 'opencode-go'
                    : modelSource.isReal
                      ? 'real'
                      : 'unset'
            }
            data-availability={modelSource.taskUnavailable ? 'unavailable' : undefined}
            title={[
              modelSource.taskToolReplyDemo ? modelSource.label : modelSource.detail,
              modelSource.taskUnavailable
                ? `未检测到本机 CLI：工程任务不可用${modelSource.unavailableReason ? `（${modelSource.unavailableReason}）` : ''}，回复路线仍按实际来源显示`
                : '',
            ]
              .filter(Boolean)
              .join(' · ')}
          >
            <Cpu size={13} aria-hidden="true" />
            {modelSource.unavailable
              ? modelSource.label
              : modelSource.isOpenCodeGo
                ? OPENCODE_GO_SOURCE_LABEL
                : modelSource.isDemo
                  ? modelSource.taskToolReplyDemo && modelSource.displayTargetName
                    ? `${modelSource.displayTargetName} · 当前为演示回复`
                    : '演示模式'
                  : modelSource.isReal
                    ? `真实 · ${modelSource.provider ?? '外部模型'}`
                    : '未配置模型'}
            {modelSource.taskUnavailable && !modelSource.unavailable
              ? ' · 工程任务不可用'
              : ''}
          </span>
        ) : null}
        {fontScale !== 'standard' ? (
          <span className="local-note scope" title={`当前使用${FONT_SCALE_LABEL[fontScale]}字号`}>
            {FONT_SCALE_LABEL[fontScale]}字号
          </span>
        ) : null}
      </div>
      <button
        type="button"
        className="cat-metrics studio-status-metrics"
        data-action="metrics"
        title={metrics.hasUsage ? `生成指标 · ${metrics.summary}` : '生成指标 · 暂无真实用量'}
        aria-label={`生成指标：${metrics.summary}`}
        onClick={() => actions.showToast('生成指标', metrics.detail, 'info')}
      >
        <span>{metrics.tps} TPS</span>
        <span>上下文 {metrics.usagePercent}</span>
        <span>缓存命中率 {metrics.cachePercent}</span>
        <small>
          {metrics.sourceLabel}
          {metrics.stateNote ? ` · ${metrics.stateNote}` : ''}
        </small>
      </button>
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
          title={`待处理事项 · ${pendingCount} · ${modLabel('I')}`}
          aria-label={`待处理事项 · ${pendingCount}`}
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
          title={`字号：${FONT_SCALE_LABEL[fontScale]}（点击切换）`}
          onClick={() =>
            actions.setFontScale(
              FONT_SCALE_ORDER[(FONT_SCALE_ORDER.indexOf(fontScale) + 1) % FONT_SCALE_ORDER.length] ??
                'standard',
            )
          }
        >
          {FONT_SCALE_LABEL[fontScale]}字号
        </button>
        <small className="studio-version" title="Matrix Studio · Matrix Agent">
          v{STUDIO_VERSION}
        </small>
      </div>
    </footer>
  )
}
