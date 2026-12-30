import type {
  ConversationProjection,
  StudioTarget,
} from '../../types'
import type { DraftState } from '../types'

/**
 * Pure target identity, source-description and draft-target policy helpers.
 *
 * Keep this module free of runtime imports from sibling workspace modules so
 * the regression tests can import it directly with Node's type stripping.
 */

/** Local OpenCode Go cloud model exposed as a built-in Studio model target. */
export const OPENCODE_GO_PROVIDER_ID = 'opencode-go'
export const OPENCODE_GO_TARGET_ID = 'mdl-opencode-go-deepseek-v41-flash'
export const OPENCODE_GO_REMOTE_MODEL = 'deepseek-v4.1-flash'
export const OPENCODE_GO_DISPLAY_NAME = 'DeepSeek V4.1 Flash'
export const OPENCODE_GO_SOURCE_LABEL = 'OpenCode Go · 本机登录 · 云端生成'

export interface ModelCatalogEntry {
  id: string
  name: string
  provider: string
  providerId: string
  code: string
  enabled: boolean
  demo?: boolean
  source?: string
  remoteModel?: string
  credentialState?: string
}

export type ModelCatalog = Record<string, ModelCatalogEntry>

export const EMPTY_MODEL_CATALOG: ModelCatalog = {}

export interface OpenCodeGoEntryLike {
  id?: string | null
  name?: string | null
  provider?: string | null
  providerId?: string | null
  code?: string | null
  remoteModel?: string | null
  remote_model?: string | null
  source?: string | null
}

function normalized(value: unknown): string {
  return typeof value === 'string' ? value.trim().toLowerCase() : ''
}

export function isOpenCodeGoProvider(value: unknown): boolean {
  const key = normalized(value)
  if (!key) return false
  return (
    key === 'opencode-go' ||
    key === 'opencode_go' ||
    key === 'opencode go' ||
    key === 'opencodego'
  )
}

export function isOpenCodeGoEntry(entry: OpenCodeGoEntryLike | null | undefined): boolean {
  if (!entry) return false
  if (entry.id === OPENCODE_GO_TARGET_ID) return true
  if (
    isOpenCodeGoProvider(entry.providerId) ||
    isOpenCodeGoProvider(entry.provider) ||
    isOpenCodeGoProvider(entry.source)
  ) {
    return true
  }
  const code = normalized(entry.code ?? entry.remoteModel ?? entry.remote_model)
  if (code === OPENCODE_GO_REMOTE_MODEL) {
    const context = [entry.id, entry.name, entry.providerId, entry.provider, entry.source]
      .filter(Boolean)
      .join(' ')
    if (/opencode[\s_-]*go/i.test(context)) return true
  }
  return false
}

export function isOpenCodeGoModel(
  id: string | null | undefined,
  catalog?: ModelCatalog,
): boolean {
  if (!id) return false
  if (id === OPENCODE_GO_TARGET_ID) return true
  return isOpenCodeGoEntry(catalog?.[id])
}

function targetKeyOf(target: Pick<StudioTarget, 'kind' | 'id' | 'version'>): string {
  return `${target.kind}:${target.id}:${target.version}`
}

function parseTargetKey(
  key: string | null | undefined,
): { kind: string; id: string; version: number } | null {
  if (!key) return null
  const [kind, id, version] = key.split(':')
  const num = Number(version)
  if (!kind || !id || !Number.isFinite(num)) return null
  return { kind, id, version: num }
}

function isTargetReplyCapable(target: StudioTarget | null | undefined): boolean {
  return !!target && (target.routes.includes('reply') || target.routes.length === 0)
}

/**
 * A target that explicitly reports `availability.state === 'unavailable'`
 * cannot run its engineering task route. Reply remains separately governed by
 * `routes` so real model sources can still be shown and used. `unknown` never
 * blocks a route. Callers must not auto-rewrite an existing task draft into a
 * reply; they keep the task intent, block send, and offer an explicit switch.
 */
function isTargetExplicitlyUnavailable(target: StudioTarget | null | undefined): boolean {
  return target?.availability?.state === 'unavailable'
}

function isTargetTaskCapable(target: StudioTarget | null | undefined): boolean {
  return !!target && target.routes.includes('task')
}

export interface TargetAvailabilityInfo {
  /** True only for an explicit backend `unavailable` result. */
  unavailable: boolean
  /** Raw backend probe reason, or a human fallback. */
  reason: string
  /** Short label such as `未检测到本机 DSH CLI`. */
  label: string
  /** Full explanation including the preserved reply-route behavior. */
  detail: string
}

export function targetAvailabilityInfo(
  target: StudioTarget | null | undefined,
): TargetAvailabilityInfo {
  if (!target || !isTargetExplicitlyUnavailable(target)) {
    return { unavailable: false, reason: '', label: '', detail: '' }
  }
  const rawReason = target.availability?.reason?.trim() ?? ''
  const harness = target.harness?.trim() ?? ''
  const label = harness ? `未检测到本机 ${harness} CLI` : '未检测到本机引擎 CLI'
  const reason = rawReason || '后端探测未找到可用的本机 CLI。'
  return {
    unavailable: true,
    reason,
    label,
    detail: `${label}（${reason}）；工程任务路线已阻止，回复路线仍按实际模型来源显示。`,
  }
}

type RuntimeTarget = StudioTarget & {
  isDemo?: boolean
  demo?: boolean
  source?: string
  origin?: string
  provenance?: string
  provider?: string
  providerName?: string
  providerId?: string
  adapter?: string
  runtime?: string
  modelSource?: string
}

/**
 * Direct OpenCode Go model identity is strictly `kind=model` plus the fixed
 * model target id. A custom Bot/Agent whose default model is OpenCode Go is a
 * different target identity and must keep its own role name and kind.
 */
export function isDirectOpenCodeGoTarget(
  target: StudioTarget | null | undefined,
  catalog?: ModelCatalog,
): boolean {
  if (!target || target.kind !== 'model') return false
  return target.id === OPENCODE_GO_TARGET_ID || isOpenCodeGoModel(target.id, catalog)
}

/** Backwards-compatible name for the direct built-in OpenCode Go target check. */
export function isOpenCodeGoTarget(
  target: StudioTarget | null | undefined,
  catalog?: ModelCatalog,
): boolean {
  return isDirectOpenCodeGoTarget(target, catalog)
}

export function openCodeGoDisplayName(
  target?: StudioTarget | null,
  catalog?: ModelCatalog,
): string {
  const name = target?.name?.trim()
  if (name && /deepseek/i.test(name)) return name
  const catalogName = target ? catalog?.[target.id]?.name?.trim() : ''
  if (catalogName && /deepseek/i.test(catalogName)) return catalogName
  return OPENCODE_GO_DISPLAY_NAME
}

export function findOpenCodeGoTarget(
  targets: StudioTarget[],
  catalog?: ModelCatalog,
): StudioTarget | null {
  const matches = targets.filter((target) => {
    if (!isTargetReplyCapable(target)) return false
    if (!isDirectOpenCodeGoTarget(target, catalog)) return false
    const meta = target.kind === 'model' ? catalog?.[target.id] : undefined
    return meta?.enabled !== false
  })
  return (
    matches.find((target) => target.kind === 'model' && target.id === OPENCODE_GO_TARGET_ID) ??
    matches.find((target) => target.kind === 'model') ??
    null
  )
}

export interface TargetSourceInfo {
  isDemo: boolean
  isReal: boolean
  isOpenCodeGo: boolean
  /** True for Matrix/engine/Agent task-capable tool targets shown as real engineering. */
  isTaskTool: boolean
  /** Engine/Agent task-capable target on the ordinary fixture reply route. */
  taskToolReplyDemo?: boolean
  /** Explicit engine unavailability (only for task route or picker summary). */
  unavailable?: boolean
  /** Task route blocked by explicit engine unavailability; reply remains usable. */
  taskUnavailable?: boolean
  unavailableReason?: string
  /** Full display label, e.g. 演示模式 · 本地离线回复 / 真实模型 · DeepSeek */
  label: string
  /** Compact badge, e.g. 演示 / 真实 */
  shortLabel: string
  provider: string | null
  providerId: string | null
  modelName: string | null
  detail: string
}

const DEMO_MODEL_IDS = new Set(['mdl-chat', 'mdl-vision'])
const DEMO_PROVIDER_IDS = new Set(['fixture', 'demo', 'mock', 'offline'])
const DEMO_TEXT_RE = /(fixture|演示|demo|mock|模拟|占位|离线模板)/i
const SEEDED_DEMO_TARGET_IDS = new Set(['mdl-chat', 'mdl-vision', 'ag-qh', 'bot-release'])

function looksLikeDemoProvider(value: unknown): boolean {
  const key = normalized(value)
  return Boolean(key) && DEMO_PROVIDER_IDS.has(key)
}

function looksLikeTruthyDemoFlag(value: unknown): boolean {
  if (value === true) return true
  const key = normalized(value)
  return key === 'true' || key === '1' || key === 'demo' || key === 'fixture' || key === 'mock'
}

export function isDemoModelId(id: string | null | undefined, catalog?: ModelCatalog): boolean {
  if (!id) return false
  const meta = catalog?.[id]
  if (meta) {
    if (
      looksLikeDemoProvider(meta.providerId) ||
      looksLikeDemoProvider(meta.provider) ||
      DEMO_TEXT_RE.test(meta.providerId ?? '') ||
      DEMO_TEXT_RE.test(meta.provider ?? '')
    ) {
      return true
    }
  }
  if (DEMO_MODEL_IDS.has(id)) return true
  if (!meta && DEMO_TEXT_RE.test(id)) return true
  return false
}

function providerFromBio(bio: string | null | undefined): string | null {
  if (!bio) return null
  const custom = /自定义模型\s*[·•]\s*([^·•]+?)(?:\s*[·•]|$)/.exec(bio)
  if (custom?.[1]?.trim()) return custom[1].trim()
  const source = /(?:来源|供应商)\s*[:：]\s*([^·•]+?)(?:\s*[·•]|$)/.exec(bio)
  if (source?.[1]?.trim()) return source[1].trim()
  return null
}

function explicitTargetSource(target: RuntimeTarget): {
  demo: boolean | null
  provider: string | null
} {
  const raw = target as unknown as Record<string, unknown>
  const demoFlag =
    looksLikeTruthyDemoFlag(raw.isDemo) || looksLikeTruthyDemoFlag(raw.demo)
  const markers = [raw.source, raw.origin, raw.provenance, raw.adapter, raw.runtime, raw.modelSource]
    .map(normalized)
    .filter(Boolean)
  const explicitDemo =
    demoFlag ||
    markers.some(
      (marker) =>
        marker === 'demo' ||
        marker === 'fixture' ||
        marker === 'mock' ||
        marker === 'offline' ||
        marker === 'simulated' ||
        looksLikeDemoProvider(marker),
    )
  const rawProvider =
    (typeof raw.provider === 'string' && raw.provider.trim()) ||
    (typeof raw.providerName === 'string' && raw.providerName.trim()) ||
    null
  const rawProviderId =
    typeof raw.providerId === 'string' && raw.providerId.trim()
      ? raw.providerId.trim()
      : null
  const provider =
    rawProvider && !looksLikeDemoProvider(rawProvider)
      ? rawProvider
      : rawProviderId && !looksLikeDemoProvider(rawProviderId)
        ? rawProviderId
        : rawProvider ?? rawProviderId
  return {
    demo: explicitDemo ? true : markers.includes('real') || markers.includes('provider') ? false : null,
    provider: provider && !looksLikeDemoProvider(provider) ? provider : null,
  }
}

function selectedModelIdForTarget(
  target: StudioTarget,
  selectedModelId?: string | null,
): string | null {
  if (selectedModelId) return selectedModelId
  if (target.defaultModelId) return target.defaultModelId
  return target.models?.[0]?.id ?? null
}

export function targetUsesOpenCodeGoSource(
  target: StudioTarget | null | undefined,
  catalog?: ModelCatalog,
  selectedModelId?: string | null,
): boolean {
  if (!target) return false
  if (isDirectOpenCodeGoTarget(target, catalog)) return true
  const modelId =
    selectedModelId ??
    selectedModelIdForTarget(target, selectedModelId)
  return isOpenCodeGoModel(modelId, catalog)
}

/**
 * Describe the actual source/status of a target. The optional route hint lets
 * callers distinguish ordinary reply turns from real engineering/task routes.
 * Only fixture-backed ordinary replies are marked as local demo.
 */
export function describeTargetSource(
  target: StudioTarget | null | undefined,
  catalog?: ModelCatalog,
  selectedModelId?: string | null,
  routeHint?: 'reply' | 'task' | string | null,
): TargetSourceInfo {
  if (!target) {
    return {
      isDemo: false,
      isReal: false,
      isOpenCodeGo: false,
      isTaskTool: false,
      label: '未选择模型',
      shortLabel: '未选择',
      provider: null,
      providerId: null,
      modelName: null,
      detail: '尚未选择可用对象。',
    }
  }
  const runtime = target as RuntimeTarget
  const explicit = explicitTargetSource(runtime)
  const modelIds = [
    selectedModelId ?? null,
    target.kind === 'model' ? target.id : null,
    target.defaultModelId ?? null,
    ...(target.models ?? []).map((model) => model.id),
  ].filter((id): id is string => Boolean(id))
  const uniqueModelIds = Array.from(new Set(modelIds))
  const selectedModel =
    (selectedModelId
      ? target.models?.find((model) => model.id === selectedModelId)
      : null) ??
    target.models?.find((model) => model.id === target.defaultModelId) ??
    target.models?.[0] ??
    null
  const catalogChoice = uniqueModelIds
    .map((id) => catalog?.[id])
    .find((entry): entry is ModelCatalogEntry => Boolean(entry))
  const modelName =
    selectedModel?.name ?? catalogChoice?.name ?? (target.kind === 'model' ? target.name : null)
  const route =
    routeHint === 'reply' || routeHint === 'task' ? routeHint : null
  const taskCapable = isTargetTaskCapable(target)
  const directOpenCodeGo = isDirectOpenCodeGoTarget(target, catalog)
  const openCodeGoSource = targetUsesOpenCodeGoSource(
    target,
    catalog,
    selectedModelId ?? null,
  )
  const availability = targetAvailabilityInfo(target)
  const taskAvailable = taskCapable && !availability.unavailable
  const declaresTaskRoute = target.routes.includes('task')
  if (availability.unavailable && declaresTaskRoute && (route === 'task' || route === null)) {
    return {
      isDemo: false,
      isReal: false,
      isOpenCodeGo: false,
      isTaskTool: false,
      unavailable: true,
      taskUnavailable: true,
      unavailableReason: availability.reason,
      label:
        route === 'task'
          ? `工程任务不可用 · ${availability.label}`
          : `${availability.label} · 工程任务不可用`,
      shortLabel: '不可用',
      provider: target.harness?.trim() || target.name || null,
      providerId: null,
      modelName,
      detail: availability.detail,
    }
  }

  if (directOpenCodeGo) {
    const displayName = openCodeGoDisplayName(target, catalog)
    return {
      isDemo: false,
      isReal: true,
      isOpenCodeGo: true,
      isTaskTool: false,
      label: OPENCODE_GO_SOURCE_LABEL,
      shortLabel: 'OpenCode Go',
      provider: 'OpenCode Go',
      providerId: OPENCODE_GO_PROVIDER_ID,
      modelName: displayName,
      detail: `${displayName} · ${OPENCODE_GO_SOURCE_LABEL}（通过本机 OpenCode Go 登录调用云端模型；登录状态由本机 OpenCode 管理，未在 Matrix Studio 验证）`,
    }
  }

  // Task routes for collaboration/engine/Agent targets are real engineering
  // execution status, never local demo text.
  const toolKind = target.kind === 'team' || target.kind === 'engine' || target.kind === 'agent'
  if (toolKind && taskAvailable && (route === 'task' || route === null)) {
    if (target.kind === 'team') {
      return {
        isDemo: false,
        isReal: true,
        isOpenCodeGo: false,
        isTaskTool: true,
        label:
          route === 'task'
            ? '工程调度 · 多仓协作'
            : '协作对象 · 支持工程调度',
        shortLabel: route === 'task' ? '工程调度' : '协作',
        provider: target.name || 'Matrix',
        providerId: null,
        modelName,
        detail:
          route === 'task'
            ? `${target.name} · Matrix 协调多仓任务`
            : `${target.name} · 普通回复提供分工建议，工程任务由 Matrix 协调多仓执行`,
      }
    }
    if (target.kind === 'engine') {
      const harness = target.harness?.trim() || target.name
      return {
        isDemo: false,
        isReal: true,
        isOpenCodeGo: false,
        isTaskTool: true,
        label:
          route === 'task'
            ? `工程引擎 · ${harness}`
            : `工程引擎 · ${harness}（支持工程任务）`,
        shortLabel: '工程引擎',
        provider: harness,
        providerId: null,
        modelName,
        detail: `${target.name} · 工程任务由本机 ${harness} 引擎执行`,
      }
    }
    const harness = target.harness?.trim()
    return {
      isDemo: false,
      isReal: true,
      isOpenCodeGo: false,
      isTaskTool: true,
      label:
        route === 'task'
          ? `Agent 任务${harness ? ` · ${harness}` : ''}`
          : `Agent${harness ? ` · ${harness}` : ''}（支持工程任务）`,
      shortLabel: 'Agent',
      provider: harness || target.name,
      providerId: null,
      modelName,
      detail: `${target.name} · Agent 任务${harness ? ` · ${harness}` : ''}`,
    }
  }

  // Collaboration targets keep route semantics visible: task-capable tool
  // status above, reply route as collaboration advice rather than demo, and
  // unknown route (picker/status) as a real collaboration capability.
  if (target.kind === 'team' && taskCapable) {
    if (route === 'reply') {
      return {
        isDemo: false,
        isReal: true,
        isOpenCodeGo: false,
        isTaskTool: false,
        label: '协作回复 · 分工建议',
        shortLabel: '协作回复',
        provider: target.name || '协作',
        providerId: null,
        modelName,
        detail: `${target.name} · 本轮提供分工建议，切换到工程任务可协调多仓执行`,
      }
    }
    return {
      isDemo: false,
      isReal: true,
      isOpenCodeGo: false,
      isTaskTool: true,
      label: '协作对象 · 支持工程调度',
      shortLabel: '协作',
      provider: target.name || 'Matrix',
      providerId: null,
      modelName,
      detail: `${target.name} · 普通回复提供分工建议，工程任务由 Matrix 协调多仓执行`,
    }
  }

  if (openCodeGoSource && explicit.demo !== true) {
    const displayName =
      selectedModel?.name ??
      catalogChoice?.name ??
      openCodeGoDisplayName(null, catalog)
    return {
      isDemo: false,
      isReal: true,
      isOpenCodeGo: true,
      isTaskTool: false,
      label: OPENCODE_GO_SOURCE_LABEL,
      shortLabel: 'OpenCode Go',
      provider: 'OpenCode Go',
      providerId: OPENCODE_GO_PROVIDER_ID,
      modelName: displayName,
      detail: `${target.name} · ${displayName} · ${OPENCODE_GO_SOURCE_LABEL}（通过本机 OpenCode Go 登录调用云端模型；登录状态由本机 OpenCode 管理，未在 Matrix Studio 验证）`,
    }
  }

  const realModelIds = uniqueModelIds.filter(
    (id) => !isDemoModelId(id, catalog) && catalog?.[id]?.enabled !== false,
  )
  const selectedEffectiveId = selectedModelIdForTarget(target, selectedModelId)
  const selectedIsDemo =
    Boolean(selectedEffectiveId && isDemoModelId(selectedEffectiveId, catalog))
  const metaDemo =
    uniqueModelIds.some((id) => isDemoModelId(id, catalog)) ||
    DEMO_MODEL_IDS.has(target.id) ||
    DEMO_TEXT_RE.test(target.id) ||
    DEMO_TEXT_RE.test(target.bio ?? '')
  const demoBySeed =
    SEEDED_DEMO_TARGET_IDS.has(target.id) &&
    (target.kind === 'team' || realModelIds.length === 0)
  const bioProvider = providerFromBio(target.bio)
  const provider =
    explicit.provider ??
    (catalogChoice && !looksLikeDemoProvider(catalogChoice.provider) && !looksLikeDemoProvider(catalogChoice.providerId)
      ? catalogChoice.provider || catalogChoice.providerId
      : null) ??
    (bioProvider && !looksLikeDemoProvider(bioProvider) ? bioProvider : null)

  let isDemo = false
  let isReal = false
  if (explicit.demo === true) {
    isDemo = true
  } else if (explicit.demo === false) {
    isReal = true
  } else if (target.kind === 'model') {
    if (realModelIds.includes(target.id) || (!metaDemo && realModelIds.length > 0)) {
      isReal = true
    } else if (metaDemo || bioProvider) {
      // Custom imported models carry the "自定义模型 · provider · code" bio even
      // before the model catalog request returns.
      isReal = Boolean(bioProvider)
      isDemo = !isReal
    } else {
      isDemo = true
    }
  } else if (target.models?.length && selectedIsDemo && target.kind !== 'team') {
    // Engine/Agent/Bot ordinary reply whose actually selected model is a
    // fixture model really does go through the local fixture adapter.
    isDemo = true
  } else if (realModelIds.length > 0) {
    isReal = true
  } else if (metaDemo || demoBySeed || DEMO_TEXT_RE.test(target.bio ?? '')) {
    isDemo = true
  } else if (target.models?.length) {
    isDemo = true
  } else {
    // Targets without model metadata are treated as local demo unless they
    // were classified above as real engineering/collaboration targets.
    isDemo = true
  }

  if (isDemo) {
    const taskToolReplyDemo =
      toolKind && taskAvailable && route === 'reply' && target.kind !== 'team'
    if (taskToolReplyDemo) {
      const engineLabel =
        target.kind === 'engine'
          ? '引擎'
          : target.kind === 'agent'
            ? 'Agent'
            : '协作'
      const useLabel = target.kind === 'agent' ? ` ${engineLabel}` : engineLabel
      const harness = target.harness?.trim() || target.name
      return {
        isDemo: true,
        isReal: false,
        isOpenCodeGo: false,
        isTaskTool: false,
        taskToolReplyDemo: true,
        label: `${target.name} · 当前为演示回复，请切工程任务使用${useLabel}`,
        shortLabel: '演示',
        provider: null,
        providerId: null,
        modelName,
        detail: `${target.name} · 本地演示回复不会调用 ${harness} ${engineLabel}。切换到工程任务可使用${engineLabel}。`,
      }
    }
    const detail = `${target.name} · 本地演示回复（不发送到外部服务）`
    return {
      isDemo: true,
      isReal: false,
      isOpenCodeGo: false,
      isTaskTool: false,
      label: '演示模式 · 本地离线回复',
      shortLabel: '演示',
      provider: null,
      providerId: null,
      modelName,
      detail,
    }
  }
  if (isReal) {
    const label = provider ? `真实模型 · ${provider}` : '真实模型'
    return {
      isDemo: false,
      isReal: true,
      isOpenCodeGo: false,
      isTaskTool: false,
      label,
      shortLabel: '真实',
      provider,
      providerId: catalogChoice?.providerId ?? null,
      modelName,
      detail: `${target.name} · ${label}${modelName ? ` · ${modelName}` : ''}`,
    }
  }
  return {
    isDemo: false,
    isReal: false,
    isOpenCodeGo: false,
    isTaskTool: false,
    label: '未选择模型',
    shortLabel: '未选择',
    provider: null,
    providerId: null,
    modelName,
    detail: '尚未选择可用对象。',
  }
}

export function targetRouteSummary(target: StudioTarget | null | undefined): string {
  if (!target) return ''
  const routes = target.routes ?? []
  const reply = routes.length === 0 || routes.includes('reply')
  const task = routes.includes('task')
  const unavailable = isTargetExplicitlyUnavailable(target)
  if (unavailable && task) {
    if (reply) return '回复（工程任务不可用）'
    return '工程任务（不可用）'
  }
  if (reply && task) return '回复 / 工程任务'
  if (task) return '工程任务'
  if (reply) return '回复'
  return ''
}

export function hasRealModelTarget(
  targets: StudioTarget[],
  catalog?: ModelCatalog,
): boolean {
  return targets.some((target) => {
    if (!isTargetReplyCapable(target)) return false
    const meta = target.kind === 'model' ? catalog?.[target.id] : undefined
    if (meta && meta.enabled === false) return false
    const source = describeTargetSource(target, catalog)
    return source.isReal && !source.isDemo && !source.isTaskTool
  })
}

/**
 * True when a non-OpenCode-Go real reply target is configured. OpenCode Go is
 * gated behind explicit selection, so it must not hide the local demo hint or
 * silently replace an already configured model.
 */
export function hasOtherRealModelTarget(
  targets: StudioTarget[],
  catalog?: ModelCatalog,
): boolean {
  return targets.some((target) => {
    if (!isTargetReplyCapable(target)) return false
    if (isOpenCodeGoTarget(target, catalog)) return false
    const meta = target.kind === 'model' ? catalog?.[target.id] : undefined
    if (meta && meta.enabled === false) return false
    const source = describeTargetSource(target, catalog)
    return source.isReal && !source.isDemo && !source.isOpenCodeGo && !source.isTaskTool
  })
}

/**
 * Default target for a brand-new empty draft: prefer an imported/enabled real
 * model, then any real reply-capable target, then fall back to the original
 * prototype ordering (which keeps offline demo sending working). OpenCode Go
 * cloud models and task-only tool targets are excluded here: they are only
 * used after an explicit pick.
 */
export function pickPreferredTarget(
  targets: StudioTarget[],
  catalog?: ModelCatalog,
): StudioTarget | null {
  const usableReal = targets.filter((target) => {
    if (!isTargetReplyCapable(target)) return false
    if (isOpenCodeGoTarget(target, catalog)) return false
    const meta = target.kind === 'model' ? catalog?.[target.id] : undefined
    if (meta && meta.enabled === false) return false
    const source = describeTargetSource(target, catalog)
    return source.isReal && !source.isOpenCodeGo && !source.isTaskTool
  })
  const realModel = usableReal.find((target) => target.kind === 'model')
  if (realModel) return realModel
  if (usableReal.length) return usableReal[0]!
  // Offline demo catalogs keep their legacy default fixture model. Production
  // catalogs without a configured reply model must return null so the
  // composer shows the onboarding setup card instead of auto-selecting a
  // task-only engine, collaboration team or gated OpenCode Go target.
  return (
    targets.find(
      (target) =>
        target.kind === 'model' &&
        isTargetReplyCapable(target) &&
        !isOpenCodeGoTarget(target, catalog),
    ) ?? null
  )
}

function recordOf(value: unknown): Record<string, unknown> {
  return value && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {}
}

function stringOf(value: unknown): string {
  return typeof value === 'string' ? value : ''
}

/**
 * Projection helper used by generation status/error surfaces to show OpenCode
 * Go login/install guidance when a failed turn targeted the cloud model.
 */
export function projectionUsesOpenCodeGo(
  projection: ConversationProjection | null | undefined,
  targets: StudioTarget[],
  catalog?: ModelCatalog,
): boolean {
  if (!projection) return false
  const items = (projection.items ?? []).toSorted((left, right) => left.seq - right.seq)
  for (let index = items.length - 1; index >= 0; index -= 1) {
    const item = items[index]!
    if (item.sourceType !== 'studio_user' && item.sourceType !== 'user_input') continue
    const payload = recordOf(item.payload)
    const targetName = stringOf(payload.targetName)
    const modelId = stringOf(payload.modelId)
    const rawTarget = recordOf(payload.target)
    const targetId = stringOf(rawTarget.id)
    const targetKind = stringOf(rawTarget.kind)
    if (
      targetId === OPENCODE_GO_TARGET_ID ||
      modelId === OPENCODE_GO_TARGET_ID ||
      isOpenCodeGoModel(modelId, catalog) ||
      isOpenCodeGoModel(targetId, catalog)
    ) {
      return true
    }
    if (isOpenCodeGoProvider(payload.provider) || isOpenCodeGoProvider(payload.providerId)) {
      return true
    }
    const target =
      targets.find(
        (entry) =>
          (targetName && entry.name === targetName) ||
          (modelId && entry.id === modelId) ||
          (targetId && entry.id === targetId && (!targetKind || entry.kind === targetKind)),
      ) ?? null
    if (target && describeTargetSource(target, catalog, modelId || null).isOpenCodeGo) return true
    return false
  }
  return false
}

export function draftHasContent(
  draft: Pick<DraftState, 'body' | 'attachments'> | null | undefined,
): boolean {
  if (!draft) return false
  return Boolean((draft.body ?? '').trim()) || (draft.attachments?.length ?? 0) > 0
}

/** Persisted draft tabs (`draft:*`) that still carry user content. */
export function contentDraftKeys(
  drafts: Record<string, unknown> | null | undefined,
): string[] {
  if (!drafts) return []
  return Object.keys(drafts).filter(
    (key) => key.startsWith('draft:') && draftHasContent(drafts[key] as DraftState),
  )
}

export function closedDraftKeys(drafts: Record<string, DraftState>): string[] {
  return contentDraftKeys(drafts)
    .filter((key) => drafts[key].closedAt)
    .toSorted((a, b) => drafts[b].closedAt! - drafts[a].closedAt!)
}

export interface LastConversationTarget {
  kind: string
  id: string
  version: number | null
  modelId: string | null
  name: string | null
  route: string | null
  intent: string | null
  /** Explicit per-turn project scope recorded on this conversation's last user turn. */
  projectIds: string[] | null
}

/**
 * Last user-turn target recorded in this conversation's own projection.
 * Never reads other conversations or global preference.
 */
export function lastConversationTarget(
  projection: ConversationProjection | null | undefined,
): LastConversationTarget | null {
  if (!projection) return null
  const items = [...(projection.items ?? [])].sort((left, right) => left.seq - right.seq)
  for (let index = items.length - 1; index >= 0; index -= 1) {
    const item = items[index]!
    if (item.sourceType !== 'studio_user' && item.sourceType !== 'user_input') continue
    const payload = recordOf(item.payload)
    // Real engineering task inputs store Studio metadata under
    // payload.studio.target (user_input), while ordinary Studio replies use
    // flat payload.target fields (studio_user). Support both without changing
    // the wire shape.
    const studio = recordOf(payload.studio)
    const nestedTarget = recordOf(studio.target)
    const flatTarget = recordOf(payload.target)
    const rawTarget =
      stringOf(nestedTarget.kind) && stringOf(nestedTarget.id)
        ? nestedTarget
        : flatTarget
    const kind = stringOf(rawTarget.kind)
    const id = stringOf(rawTarget.id)
    const version =
      typeof rawTarget.version === 'number' && Number.isFinite(rawTarget.version)
        ? rawTarget.version
        : null
    if (!kind || !id) continue
    const modelId =
      stringOf(payload.modelId) ||
      stringOf(rawTarget.modelId) ||
      stringOf(studio.modelId) ||
      null
    const rawProjectIds = Array.isArray(payload.projectIds)
      ? payload.projectIds
      : Array.isArray(studio.projectIds)
        ? studio.projectIds
        : null
    const projectIds = rawProjectIds
      ? Array.from(
          new Set(
            rawProjectIds.filter(
              (entry): entry is string =>
                typeof entry === 'string' && entry.trim().length > 0,
            ),
          ),
        )
      : null
    const requestedAction =
      stringOf(payload.requestedAction) || stringOf(studio.requestedAction)
    const explicitRoute = stringOf(payload.route) || stringOf(studio.route)
    const route =
      explicitRoute ||
      (['investigate', 'modify', 'plan'].includes(requestedAction)
        ? 'task'
        : requestedAction === 'message' || requestedAction === 'ask'
          ? 'reply'
          : null)
    return {
      kind,
      id,
      version,
      modelId,
      name: stringOf(payload.targetName) || stringOf(studio.targetName) || null,
      route,
      intent: stringOf(payload.intent) || stringOf(studio.intent) || null,
      projectIds,
    }
  }
  return null
}

export function targetKeyFromConversationRef(
  ref: LastConversationTarget | null | undefined,
): string | null {
  if (!ref) return null
  return `${ref.kind}:${ref.id}:${ref.version ?? 1}`
}

/**
 * Restore a conversation turn's explicit project scope while keeping only
 * ids that are still valid members. Missing payload projectIds stays unknown
 * (never expanded from the full member list).
 */
export function restoredConversationProjectIds(
  ref: LastConversationTarget | null | undefined,
  members: Array<{ projectId: string }> | null | undefined,
): { projectIds: string[]; known: boolean } {
  if (!ref || !Array.isArray(ref.projectIds)) {
    return { projectIds: [], known: false }
  }
  const memberIds = new Set((members ?? []).map((member) => member.projectId))
  return {
    projectIds: ref.projectIds.filter((projectId) => memberIds.has(projectId)),
    known: true,
  }
}

export interface RestoredConversationTurn {
  targetKey: string | null
  kind: string | null
  id: string | null
  modelId: string | null
  name: string | null
  route: 'reply' | 'task' | null
  intent: DraftState['intent'] | null
  projectIds: string[]
  projectScopeKnown: boolean
}

/**
 * Recover the composer's turn identity/route/intent/scope from the
 * conversation's own last user turn. Scope is filtered to current members so
 * a stale project can never escalate permissions.
 */
export function restoredConversationTurn(
  projection: ConversationProjection | null | undefined,
): RestoredConversationTurn {
  const ref = lastConversationTarget(projection)
  if (!ref) {
    return {
      targetKey: null,
      kind: null,
      id: null,
      modelId: null,
      name: null,
      route: null,
      intent: null,
      projectIds: [],
      projectScopeKnown: false,
    }
  }
  const scope = restoredConversationProjectIds(ref, projection?.members ?? [])
  const route =
    ref.route === 'task' || ref.route === 'reply' ? ref.route : null
  const intent =
    ref.intent && ['auto', 'ask', 'inspect', 'plan'].includes(ref.intent)
      ? (ref.intent as DraftState['intent'])
      : null
  return {
    targetKey: targetKeyFromConversationRef(ref),
    kind: ref.kind,
    id: ref.id,
    modelId: ref.modelId,
    name: ref.name,
    route,
    intent,
    projectIds: scope.projectIds,
    projectScopeKnown: scope.known,
  }
}

export interface TargetResolutionInput {
  targets: StudioTarget[]
  catalog?: ModelCatalog
  draft?: Pick<DraftState, 'targetKey'> | null
  projection?: ConversationProjection | null
  isDraft?: boolean
}

export interface TargetResolution {
  target: StudioTarget | null
  requestedKey: string | null
  requestedLabel: string | null
  source: 'draft' | 'conversation' | 'default'
  unavailable: boolean
  unavailableReason: string
}

function findTargetByKeyOrIdentity(
  targets: StudioTarget[],
  key: string,
): StudioTarget | null {
  const exact = targets.find((target) => targetKeyOf(target) === key)
  if (exact) return exact
  const parsed = parseTargetKey(key)
  if (!parsed) return null
  return findTargetByIdentity(targets, parsed.kind, parsed.id)
}

function findTargetByIdentity(
  targets: StudioTarget[],
  kind: string,
  id: string,
): StudioTarget | null {
  const candidates = targets.filter(
    (target) => target.kind === kind && target.id === id,
  )
  return (
    candidates.sort((left, right) => Number(right.version) - Number(left.version))[0] ??
    null
  )
}

function fallbackTargetLabel(
  kind: string | null,
  id: string | null,
  name: string | null,
  fallbackKey: string | null,
): string {
  if (name?.trim()) return name.trim()
  if (id === OPENCODE_GO_TARGET_ID) return OPENCODE_GO_DISPLAY_NAME
  if (id?.trim()) return id.trim()
  if (fallbackKey?.trim()) return fallbackKey.trim()
  return kind?.trim() || '原目标'
}

/**
 * Resolve the effective target for the active tab:
 * 1. explicit draft target always wins and never falls back when unavailable;
 * 2. otherwise the conversation's own last user-turn target is restored;
 * 3. otherwise a new/default draft uses the local preferred target.
 */
export function resolveTargetSelection(input: TargetResolutionInput): TargetResolution {
  const { targets, catalog, draft, projection, isDraft = false } = input
  if (!isDraft && projection?.studio?.group) {
    const group = projection.studio.group
    for (const member of group.members) {
      const key = member.target
      if (!key) continue
      const target =
        targets.find(
          (entry) => entry.kind === key.kind && entry.id === key.id && entry.version === key.version,
        ) ??
        targets.find((entry) => entry.kind === key.kind && entry.id === key.id)
      if (target) {
        return {
          target,
          requestedKey: targetKeyOf(target),
          requestedLabel: target.name,
          source: 'conversation',
          unavailable: false,
          unavailableReason: '',
        }
      }
    }
  }
  const draftKey = draft?.targetKey?.trim() ? draft.targetKey.trim() : null
  const conversationRef = !isDraft ? lastConversationTarget(projection) : null
  if (draftKey) {
    const target = findTargetByKeyOrIdentity(targets, draftKey)
    if (target) {
      return {
        target,
        requestedKey: draftKey,
        requestedLabel: target.name,
        source: 'draft',
        unavailable: false,
        unavailableReason: '',
      }
    }
    const parsed = parseTargetKey(draftKey)
    const matchingRef =
      parsed &&
      conversationRef &&
      conversationRef.kind === parsed.kind &&
      conversationRef.id === parsed.id
        ? conversationRef
        : null
    const label = fallbackTargetLabel(
      parsed?.kind ?? null,
      parsed?.id ?? null,
      matchingRef?.name ?? null,
      draftKey,
    )
    return {
      target: null,
      requestedKey: draftKey,
      requestedLabel: label,
      source: 'draft',
      unavailable: true,
      unavailableReason: `原目标 ${label} 已停用或不可用，未发送；草稿已保留，请重新选择对象后再发送。`,
    }
  }
  if (conversationRef) {
    const target = findTargetByIdentity(targets, conversationRef.kind, conversationRef.id)
    if (target) {
      return {
        target,
        requestedKey: targetKeyOf(target),
        requestedLabel: target.name,
        source: 'conversation',
        unavailable: false,
        unavailableReason: '',
      }
    }
    const key = targetKeyFromConversationRef(conversationRef)
    const label = fallbackTargetLabel(
      conversationRef.kind,
      conversationRef.id,
      conversationRef.name,
      key,
    )
    return {
      target: null,
      requestedKey: key,
      requestedLabel: label,
      source: 'conversation',
      unavailable: true,
      unavailableReason: `此会话上次使用的目标 ${label} 已停用或不可用，未发送；请重新选择对象后再发送。`,
    }
  }
  const fallback = pickPreferredTarget(targets, catalog)
  return {
    target: fallback,
    requestedKey: null,
    requestedLabel: fallback?.name ?? null,
    source: 'default',
    unavailable: false,
    unavailableReason: '',
  }
}
