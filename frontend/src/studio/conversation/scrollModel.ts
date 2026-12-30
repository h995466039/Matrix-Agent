/**
 * Pure helpers behind conversation scroll tracking and the "jump to latest"
 * affordance. Shared by ConversationArea/Composer and unit tests.
 */

export const NEAR_BOTTOM_THRESHOLD = 96
export const JUMP_MIN_OVERFLOW = 160

export interface ScrollMetrics {
  distance: number
  nearBottom: boolean
  showJump: boolean
}

export function computeScrollMetrics(input: {
  scrollHeight: number
  scrollTop: number
  clientHeight: number
}): ScrollMetrics {
  const distance = Math.max(0, input.scrollHeight - input.scrollTop - input.clientHeight)
  const nearBottom = distance < NEAR_BOTTOM_THRESHOLD
  const showJump = !nearBottom && input.scrollHeight - input.clientHeight > JUMP_MIN_OVERFLOW
  return { distance, nearBottom, showJump }
}

export interface ScrollMessageLike {
  id: string
  kind: string
}

export function messageIdsOf(items: ReadonlyArray<ScrollMessageLike> | null | undefined): string[] {
  if (!items?.length) return []
  const ids: string[] = []
  for (const item of items) {
    if (item.kind === 'message' && item.id) ids.push(item.id)
  }
  return ids
}

export function newMessageIds(
  previousIds: ReadonlySet<string>,
  items: ReadonlyArray<ScrollMessageLike> | null | undefined,
): string[] {
  return messageIdsOf(items).filter((id) => !previousIds.has(id))
}

export interface JumpButtonState {
  label: string
  ariaLabel: string
  live: boolean
  unseenCount: number
}

const ACTIVE_GENERATION_LABELS: Record<string, string> = {
  queued: '排队生成中',
  streaming: '正在生成回复',
  stopping: '正在停止回复',
}

export function formatUnseenCount(count: number): string {
  const safe = Math.max(0, Math.floor(Number.isFinite(count) ? count : 0))
  return safe > 99 ? '99+' : String(safe)
}

export function jumpButtonState(input: {
  unseenCount: number
  generationState?: string | null
  approvals?: number
}): JumpButtonState {
  const unseen = Math.max(0, Math.floor(Number.isFinite(input.unseenCount) ? input.unseenCount : 0))
  if (input.approvals && input.approvals > 0) {
    const label = `${input.approvals} 项待审批`
    const unread = unseen ? `，另有 ${formatUnseenCount(unseen)} 条新消息` : ''
    return { label, ariaLabel: '定位' + label + unread, live: true, unseenCount: unseen }
  }
  if (unseen > 0) {
    const countLabel = `${formatUnseenCount(unseen)} 条新消息`
    return {
      label: countLabel,
      ariaLabel: `回到最新消息，有 ${countLabel}`,
      live: true,
      unseenCount: unseen,
    }
  }
  const generationLabel = input.generationState
    ? ACTIVE_GENERATION_LABELS[input.generationState]
    : undefined
  if (generationLabel) {
    return {
      label: generationLabel,
      ariaLabel: `回到最新消息，${generationLabel}`,
      live: true,
      unseenCount: 0,
    }
  }
  return {
    label: '回到最新',
    ariaLabel: '回到最新消息',
    live: false,
    unseenCount: 0,
  }
}
