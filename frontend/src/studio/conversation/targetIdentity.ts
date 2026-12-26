import type {
  ConversationProjection,
  StudioTarget,
  WorkConversationListItem,
} from '../../types'

export interface ConversationTargetIdentity {
  kind: string
  id: string
  version: number | null
  name: string | null
}

function recordOf(value: unknown): Record<string, unknown> {
  return value && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {}
}

function stringOf(value: unknown): string {
  return typeof value === 'string' ? value : ''
}

/** Latest user-turn target recorded in the conversation projection. */
function projectionTargetIdentity(
  projection: ConversationProjection | null | undefined,
): ConversationTargetIdentity | null {
  if (!projection) return null
  const items = [...(projection.items ?? [])].sort((left, right) => left.seq - right.seq)
  for (let index = items.length - 1; index >= 0; index -= 1) {
    const item = items[index]!
    if (item.sourceType !== 'studio_user' && item.sourceType !== 'user_input') continue
    const payload = recordOf(item.payload)
    const studio = recordOf(payload.studio)
    const nestedTarget = recordOf(studio.target)
    const flatTarget = recordOf(payload.target)
    const rawTarget =
      stringOf(nestedTarget.kind) && stringOf(nestedTarget.id) ? nestedTarget : flatTarget
    const kind = stringOf(rawTarget.kind)
    const id = stringOf(rawTarget.id)
    if (!kind || !id) continue
    const version =
      typeof rawTarget.version === 'number' && Number.isFinite(rawTarget.version)
        ? rawTarget.version
        : null
    return {
      kind,
      id,
      version,
      name: stringOf(payload.targetName) || stringOf(studio.targetName) || null,
    }
  }
  return null
}

/** Target identity recorded on the conversation list summary (latest user turn). */
export function summaryTargetIdentity(
  item: Pick<WorkConversationListItem, 'studio'> | null | undefined,
): ConversationTargetIdentity | null {
  const studio = item?.studio
  if (!studio?.lastTargetKind || !studio?.lastTargetId) return null
  return {
    kind: studio.lastTargetKind,
    id: studio.lastTargetId,
    version: studio.lastTargetVersion ?? null,
    name: studio.lastTargetName || null,
  }
}

/** Target identity for a conversation, preferring the live projection. */
export function conversationTargetIdentity(
  item: Pick<WorkConversationListItem, 'studio'> | null | undefined,
  projection?: ConversationProjection | null,
): ConversationTargetIdentity | null {
  const projected = projectionTargetIdentity(projection)
  if (projected) return projected
  return summaryTargetIdentity(item)
}

export function conversationMatchesTarget(
  item: Pick<WorkConversationListItem, 'studio'> | null | undefined,
  kind: string,
  id: string,
  projection?: ConversationProjection | null,
): boolean {
  const identity = conversationTargetIdentity(item, projection)
  return Boolean(identity && identity.kind === kind && identity.id === id)
}

/** Find the enabled Studio target matching a recorded conversation identity. */
export function findTargetByIdentity(
  targets: StudioTarget[],
  identity: Pick<ConversationTargetIdentity, 'kind' | 'id'> | null | undefined,
): StudioTarget | null {
  if (!identity) return null
  return (
    targets.find((target) => target.kind === identity.kind && target.id === identity.id) ??
    null
  )
}
