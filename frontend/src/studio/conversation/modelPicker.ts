import type { StudioModelDescriptor, StudioTarget } from '../../types'
import type { DraftState } from '../types'
import type { ModelCatalog, ModelCatalogEntry } from './targetPolicy'

/**
 * Pure helpers for the Orca-style model/object picker and AI author naming.
 *
 * Keep this module free of runtime imports from sibling workspace modules so
 * the regression tests can import it directly with Node's type stripping.
 */

export const OPENCODE_GO_TARGET_ID = 'mdl-opencode-go-deepseek-v41-flash'
export const OPENCODE_GO_GROUP_LABEL = 'OpenCode Go'

export type PickerGroupKind =
  | 'opencode-go'
  | 'provider'
  | 'demo'
  | 'engine'
  | 'agent'
  | 'bot'
  | 'team'

export type PickerGroupIcon =
  | 'cloud'
  | 'cpu'
  | 'flask'
  | 'terminal'
  | 'agent'
  | 'bot'
  | 'team'

export interface PickerEntry {
  /** Stable selection key (`targetKey` or `targetKey|modelId`). */
  key: string
  target: StudioTarget
  model: StudioModelDescriptor | null
  name: string
  targetName: string
  kind: StudioTarget['kind']
  isEngineTask: boolean
  searchText: string
}

export interface PickerGroup {
  id: string
  label: string
  kind: PickerGroupKind
  typeLabel: string
  icon: PickerGroupIcon
  order: number
  entries: PickerEntry[]
  searchText: string
}

export interface AiDisplayNameInput {
  target?: StudioTarget | null
  targetName?: string | null
  authorName?: string | null
  authorRef?: string | null
  modelId?: string | null
  catalog?: ModelCatalog
}

const REASONING_ORDER = [
  'auto',
  'none',
  'off',
  'minimal',
  'low',
  'medium',
  'high',
  'xhigh',
  'max',
  'ultra',
]

const DEMO_BIO_RE = /(fixture|本地演示|演示模型|演示回复)/i
const DEMO_PROVIDER_IDS = new Set(['fixture', 'demo', 'mock', 'offline'])
const DEMO_MODEL_IDS = new Set(['mdl-chat', 'mdl-vision'])
const ENGINE_LABEL_BY_HARNESS: Record<string, string> = {
  PI: 'Pi',
  DSH: 'DSH',
  OPENCODE: 'OpenCode',
}
const ENGINE_LABEL_BY_ID: Record<string, string> = {
  'eng-pi': 'Pi',
  'eng-dsh': 'DSH',
  'eng-opencode': 'OpenCode',
}

function normalized(value: unknown): string {
  return typeof value === 'string' ? value.trim().toLowerCase() : ''
}

function targetKeyOf(target: Pick<StudioTarget, 'kind' | 'id' | 'version'>): string {
  return `${target.kind}:${target.id}:${target.version}`
}

function parseAuthorRef(ref: string | null | undefined): { kind: string; id: string } | null {
  if (!ref || !ref.startsWith('target:')) return null
  const rest = ref.slice('target:'.length)
  const index = rest.indexOf(':')
  if (index <= 0) return null
  return { kind: rest.slice(0, index), id: rest.slice(index + 1) }
}

function isOpenCodeGoProvider(value: unknown): boolean {
  const key = normalized(value)
  if (!key) return false
  return (
    key === 'opencode-go' ||
    key === 'opencode_go' ||
    key === 'opencode go' ||
    key === 'opencodego'
  )
}

function catalogMetaForTarget(
  target: StudioTarget | null | undefined,
  catalog?: ModelCatalog,
): ModelCatalogEntry | null {
  if (!target || !catalog) return null
  const ids = [
    target.id,
    target.defaultModelId ?? '',
    ...(target.models ?? []).map((model) => model.id),
  ].filter(Boolean)
  for (const id of ids) {
    const meta = catalog[id]
    if (meta) return meta
  }
  return null
}

function looksLikeOpenCodeGoText(value: unknown): boolean {
  const key = typeof value === 'string' ? value.trim() : ''
  if (!key) return false
  return /opencode[\s_-]*go/i.test(key)
}

export function isOpenCodeGoFamilyEntry(
  target: Pick<StudioTarget, 'id' | 'name' | 'bio'> & {
    harness?: string | null
    provider?: string | null
    providerId?: string | null
    source?: string | null
    remoteModel?: string | null
  },
  catalog?: ModelCatalog,
): boolean {
  if (target.id === OPENCODE_GO_TARGET_ID) return true
  if (/^mdl-opencode-go/i.test(target.id)) return true
  if (
    isOpenCodeGoProvider((target as { providerId?: string | null }).providerId) ||
    isOpenCodeGoProvider((target as { provider?: string | null }).provider) ||
    isOpenCodeGoProvider((target as { source?: string | null }).source)
  ) {
    return true
  }
  const meta = catalog?.[target.id]
  const metaForTarget = target as unknown as StudioTarget
  const related = meta ?? catalogMetaForTarget(metaForTarget, catalog)
  if (related) {
    if (
      isOpenCodeGoProvider(related.providerId) ||
      isOpenCodeGoProvider(related.provider) ||
      isOpenCodeGoProvider(related.source) ||
      looksLikeOpenCodeGoText(related.provider) ||
      looksLikeOpenCodeGoText(related.providerId) ||
      /^mdl-opencode-go/i.test(related.id)
    ) {
      return true
    }
  }
  if (
    looksLikeOpenCodeGoText(target.id) ||
    looksLikeOpenCodeGoText(target.name) ||
    looksLikeOpenCodeGoText(target.bio)
  ) {
    return true
  }
  const context = [target.id, target.name, target.bio].filter(Boolean).join(' ')
  if (/deepseek-v4\.1-flash/i.test(context) && looksLikeOpenCodeGoText(context)) return true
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

function isDemoProviderValue(value: unknown): boolean {
  const key = normalized(value)
  return Boolean(key) && DEMO_PROVIDER_IDS.has(key)
}

function isDemoTarget(
  target: StudioTarget | null | undefined,
  meta: ModelCatalogEntry | null,
): boolean {
  if (target && DEMO_MODEL_IDS.has(target.id)) return true
  if (
    meta &&
    (meta.demo === true ||
      isDemoProviderValue(meta.providerId) ||
      isDemoProviderValue(meta.provider))
  ) {
    return true
  }
  const bio = target?.bio ?? ''
  if (DEMO_BIO_RE.test(bio) && !providerFromBio(bio)) return true
  return false
}

function targetModelDescriptor(target: StudioTarget): StudioModelDescriptor | null {
  if (!target.models?.length) return null
  return (
    target.models.find((model) => model.id === target.defaultModelId) ??
    target.models.find((model) => model.id === target.id) ??
    target.models[0] ??
    null
  )
}

function entrySearchText(entry: PickerEntry, extra: string[] = []): string {
  return [
    entry.name,
    entry.targetName,
    entry.kind,
    entry.target.kind,
    entry.target.id,
    entry.target.bio ?? '',
    entry.target.harness ?? '',
    entry.model?.id ?? '',
    entry.model?.name ?? '',
    ...extra,
  ]
    .join(' ')
    .toLowerCase()
}

function makeEntry(
  target: StudioTarget,
  model: StudioModelDescriptor | null,
  options: { isEngineTask?: boolean; extraSearch?: string[]; name?: string } = {},
): PickerEntry {
  const entry: PickerEntry = {
    key: model ? `${targetKeyOf(target)}|${model.id}` : targetKeyOf(target),
    target,
    model,
    name: model ? model.name : options.name ?? target.name,
    targetName: target.name,
    kind: target.kind,
    isEngineTask: options.isEngineTask === true,
    searchText: '',
  }
  entry.searchText = entrySearchText(entry, options.extraSearch)
  return entry
}

export function buildModelPickerGroups(
  targets: StudioTarget[],
  catalog?: ModelCatalog,
): PickerGroup[] {
  const groups = new Map<string, PickerGroup>()
  const ensureGroup = (
    id: string,
    create: () => Omit<PickerGroup, 'entries' | 'searchText'>,
  ): PickerGroup => {
    let group = groups.get(id)
    if (!group) {
      group = { ...create(), entries: [], searchText: '' }
      groups.set(id, group)
    }
    return group
  }

  for (const target of targets) {
    if (target.kind === 'model') {
      const meta = catalogMetaForTarget(target, catalog)
      const goFamily = isOpenCodeGoFamilyEntry(target, catalog)
      if (goFamily) {
        const group = ensureGroup('opencode-go', () => ({
          id: 'opencode-go',
          label: OPENCODE_GO_GROUP_LABEL,
          kind: 'opencode-go',
          typeLabel: '模型',
          icon: 'cloud',
          order: 10,
        }))
        const model = targetModelDescriptor(target)
        group.entries.push(
          makeEntry(target, model, {
            extraSearch: ['opencode go', 'opencode-go', '模型', '云端'],
          }),
        )
        continue
      }
      const bioProvider = providerFromBio(target.bio)
      const providerName =
        meta &&
        !isDemoProviderValue(meta.providerId) &&
        !isDemoProviderValue(meta.provider)
          ? meta.provider || meta.providerId
          : bioProvider && !isDemoProviderValue(bioProvider)
            ? bioProvider
            : ''
      const demo = isDemoTarget(target, meta)
      if (demo && !providerName) {
        const group = ensureGroup('demo', () => ({
          id: 'demo',
          label: '演示模型',
          kind: 'demo',
          typeLabel: '模型',
          icon: 'flask',
          order: 30,
        }))
        const model = targetModelDescriptor(target)
        group.entries.push(
          makeEntry(target, model, { extraSearch: ['模型', '演示', 'fixture', '本地'] }),
        )
        continue
      }
      const providerId = meta?.providerId || meta?.provider || providerName || 'models'
      const group = ensureGroup(`provider:${providerId}`, () => ({
        id: `provider:${providerId}`,
        label: providerName || '模型',
        kind: 'provider',
        typeLabel: '模型',
        icon: 'cpu',
        order: 20,
      }))
      const model = targetModelDescriptor(target)
      group.entries.push(
        makeEntry(target, model, {
          extraSearch: ['模型', 'provider', providerName, meta?.providerId ?? ''],
        }),
      )
      continue
    }

    if (target.kind === 'engine') {
      const harness = target.harness || target.id
      const group = ensureGroup(`engine:${harness}`, () => ({
        id: `engine:${harness}`,
        label: target.name,
        kind: 'engine',
        typeLabel: '引擎',
        icon: 'terminal',
        order: 40,
      }))
      if (target.models?.length) {
        for (const model of target.models) {
          group.entries.push(
            makeEntry(target, model, {
              extraSearch: ['引擎', 'engine', target.harness ?? '', '工程任务'],
            }),
          )
        }
      } else if (target.routes.includes('task') || target.routes.length === 0) {
        group.entries.push(
          makeEntry(target, null, {
            isEngineTask: true,
            name: '工程任务',
            extraSearch: ['引擎', 'engine', target.harness ?? '', '工程任务'],
          }),
        )
      }
      continue
    }

    if (target.kind === 'agent') {
      const group = ensureGroup('agents', () => ({
        id: 'agents',
        label: 'Agent',
        kind: 'agent',
        typeLabel: 'Agent',
        icon: 'agent',
        order: 50,
      }))
      group.entries.push(
        makeEntry(target, null, { extraSearch: ['agent', '智能体', '成员'] }),
      )
      continue
    }

    if (target.kind === 'bot') {
      const group = ensureGroup('bots', () => ({
        id: 'bots',
        label: 'Bot',
        kind: 'bot',
        typeLabel: 'Bot',
        icon: 'bot',
        order: 60,
      }))
      group.entries.push(makeEntry(target, null, { extraSearch: ['bot', '助手', '机器人'] }))
      continue
    }

    if (target.kind === 'team') {
      const group = ensureGroup('teams', () => ({
        id: 'teams',
        label: '协作',
        kind: 'team',
        typeLabel: '协作',
        icon: 'team',
        order: 70,
      }))
      group.entries.push(makeEntry(target, null, { extraSearch: ['team', '协作', '团队', '协调'] }))
    }
  }

  const result = Array.from(groups.values())
  for (const group of result) {
    if (group.id === 'opencode-go') {
      group.entries.sort((left, right) => {
        const leftCli = left.target.id === OPENCODE_GO_TARGET_ID ? 0 : 1
        const rightCli = right.target.id === OPENCODE_GO_TARGET_ID ? 0 : 1
        if (leftCli !== rightCli) return leftCli - rightCli
        return left.name.localeCompare(right.name, 'zh-CN')
      })
    }
    group.searchText = [
      group.label,
      group.kind,
      group.typeLabel,
      ...group.entries.flatMap((entry) => [entry.name, entry.targetName, entry.searchText]),
    ]
      .join(' ')
      .toLowerCase()
  }
  result.sort((left, right) => {
    if (left.order !== right.order) return left.order - right.order
    return left.label.localeCompare(right.label, 'zh-CN')
  })
  return result
}

export function filterPickerGroups(groups: PickerGroup[], query: string): PickerGroup[] {
  const term = query.trim().toLowerCase()
  if (!term) return []
  const filtered: PickerGroup[] = []
  for (const group of groups) {
    const groupHit = group.searchText.includes(term)
    const entries = groupHit
      ? group.entries
      : group.entries.filter((entry) => entry.searchText.includes(term))
    if (entries.length) filtered.push({ ...group, entries })
  }
  return filtered
}

export function pickerGroupForTarget(
  groups: PickerGroup[],
  targetKey: string | null | undefined,
): PickerGroup | null {
  if (!targetKey) return null
  return (
    groups.find((group) => group.entries.some((entry) => targetKeyOf(entry.target) === targetKey)) ??
    null
  )
}

export function sortReasoningChoices(
  options: readonly string[] | null | undefined,
): DraftState['reasoningEffort'][] {
  const unique = Array.from(new Set((options ?? []).filter((entry) => Boolean(entry))))
  const known: string[] = []
  const unknown: string[] = []
  for (const entry of unique) {
    if (REASONING_ORDER.includes(entry)) known.push(entry)
    else unknown.push(entry)
  }
  known.sort((left, right) => REASONING_ORDER.indexOf(left) - REASONING_ORDER.indexOf(right))
  // `auto` is always offered first, even when callers pass only concrete tokens.
  const result = known.includes('auto') ? known : ['auto', ...known]
  return [...result, ...unknown] as DraftState['reasoningEffort'][]
}

function modelEngineLabel(
  target: StudioTarget | null | undefined,
  targetId: string | null,
  modelId: string | null,
  catalog?: ModelCatalog,
): string {
  if (target && isOpenCodeGoFamilyEntry(target, catalog)) return OPENCODE_GO_GROUP_LABEL
  if (targetId === OPENCODE_GO_TARGET_ID || /^mdl-opencode-go/i.test(targetId ?? '')) {
    return OPENCODE_GO_GROUP_LABEL
  }
  if (modelId && /^mdl-opencode-go/i.test(modelId)) return OPENCODE_GO_GROUP_LABEL
  const meta =
    (modelId ? catalog?.[modelId] : null) ??
    (targetId ? catalog?.[targetId] : null) ??
    catalogMetaForTarget(target, catalog)
  if (meta) {
    if (looksLikeOpenCodeGoText(meta.provider) || looksLikeOpenCodeGoText(meta.providerId)) {
      return OPENCODE_GO_GROUP_LABEL
    }
    if (
      meta.demo ||
      isDemoProviderValue(meta.providerId) ||
      isDemoProviderValue(meta.provider)
    ) {
      return ''
    }
    const provider = meta.provider?.trim() || meta.providerId?.trim()
    if (provider) return provider
  }
  const bioProvider = providerFromBio(target?.bio)
  if (bioProvider && !isDemoProviderValue(bioProvider)) return bioProvider
  if (looksLikeOpenCodeGoText(target?.name) || looksLikeOpenCodeGoText(target?.bio)) {
    return OPENCODE_GO_GROUP_LABEL
  }
  return ''
}

function isDemoModelContext(
  target: StudioTarget | null | undefined,
  targetId: string | null,
  modelId: string | null,
  catalog?: ModelCatalog,
): boolean {
  if (target && isDemoTarget(target, catalogMetaForTarget(target, catalog))) return true
  if (targetId && DEMO_MODEL_IDS.has(targetId)) return true
  if (modelId && DEMO_MODEL_IDS.has(modelId)) return true
  const meta =
    (modelId ? catalog?.[modelId] : null) ??
    (targetId ? catalog?.[targetId] : null) ??
    catalogMetaForTarget(target, catalog)
  return Boolean(
    meta &&
      (meta.demo ||
        isDemoProviderValue(meta.providerId) ||
        isDemoProviderValue(meta.provider)),
  )
}

/**
 * Conversation author name rules:
 * - Agent targets use the Agent name (team targets keep their collaboration name).
 * - Bot targets use the Bot name.
 * - Engine targets use the engine name.
 * - Model targets use the current engine/provider group name.
 * - Anything unknown falls back to `AI`.
 */
export function resolveAiDisplayName(input: AiDisplayNameInput): string {
  const parsed = parseAuthorRef(input.authorRef)
  const target = input.target ?? null
  const kind = target?.kind ?? parsed?.kind ?? null
  const targetId = target?.id ?? parsed?.id ?? null
  const snapshotName = (input.targetName ?? '').trim()
  const authorName = (input.authorName ?? '').trim()
  const targetName = (target?.name ?? '').trim()

  if (kind === 'agent' || kind === 'bot' || kind === 'team') {
    return targetName || snapshotName || authorName || 'AI'
  }
  if (kind === 'engine') {
    return (
      targetName ||
      snapshotName ||
      ENGINE_LABEL_BY_HARNESS[target?.harness ?? ''] ||
      ENGINE_LABEL_BY_ID[targetId ?? ''] ||
      authorName ||
      'AI'
    )
  }
  if (kind === 'model') {
    const modelId = (input.modelId ?? '').trim() || targetId
    if (isDemoModelContext(target, targetId, modelId || null, input.catalog)) {
      return 'AI'
    }
    const engine = modelEngineLabel(target, targetId, modelId || null, input.catalog)
    if (engine) return engine
    return 'AI'
  }
  return 'AI'
}
