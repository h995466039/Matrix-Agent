/* Human-only Studio local worktree API helper + terminal handoff.
 * Uses the shared P2 request/write helpers so auth and Idempotency-Key match
 * the rest of the Studio workbench. Never call these from model tools. */

import type { StudioSessionPermissionMode } from '../../types'
import { request, write } from '../../features/studio/p2/p2Api'

export interface StudioWorktreeItem {
  id: string
  path: string
  branch: string | null
  head: string | null
  isMain: boolean
  managed: boolean
  exists: boolean
  dirty: boolean
  clean: boolean
  detached: boolean
  bare: boolean
  locked: boolean
  prunable: boolean
  inUse: boolean
  activeRuns: number
  activeAttempts: number
  activeTerminals: number
  conversationIds: string[]
  linkedConversationId?: string
  canStartConversation: boolean
  canDelete: boolean
  requiresForce: boolean
  deleteBlockedReason: string | null
}

export interface StudioWorktreeList {
  conversationWorktreeId?: string
  conversationLocationId?: string
  projectId: string
  projectRoot: string
  worktreeRoot: string
  items: StudioWorktreeItem[]
}

export interface CreateStudioWorktreeBody {
  name?: string
  branch?: string
  base?: string
  conversationId?: string
  expectedLocationId?: string
}

export interface DeleteStudioWorktreeBody {
  expectedHead: string
  confirm: true
  force?: boolean
}

const enc = encodeURIComponent

function worktreesBase(projectId: string): string {
  return `/studio/projects/${enc(projectId)}/worktrees`
}

export function listProjectWorktrees(
  projectId: string,
  conversationId?: string,
): Promise<StudioWorktreeList> {
  const query = conversationId ? `?conversationId=${enc(conversationId)}` : ''
  return request<StudioWorktreeList>(`${worktreesBase(projectId)}${query}`)
}

export function createProjectWorktree(
  projectId: string,
  body: CreateStudioWorktreeBody,
): Promise<{ created: true; worktree: StudioWorktreeItem }> {
  return write<{ created: true; worktree: StudioWorktreeItem }>(
    'POST',
    worktreesBase(projectId),
    body,
  )
}

export function startWorktreeConversation(
  projectId: string,
  worktreeId: string,
  body: { expectedHead: string; expectedBranch: string; initialPermission?: StudioSessionPermissionMode },
): Promise<{ conversation: { id: string } }> {
  return write('POST', `${worktreesBase(projectId)}/${enc(worktreeId)}/conversations`, body)
}

export function deleteProjectWorktree(
  projectId: string,
  worktreeId: string,
  body: DeleteStudioWorktreeBody,
): Promise<{
  removed: true
  id: string
  path: string
  branch: string | null
  head: string | null
  branchRetained: boolean
}> {
  return write(
    'DELETE',
    `${worktreesBase(projectId)}/${enc(worktreeId)}`,
    body,
  )
}

export interface PendingTerminalTarget {
  conversationId: string
  projectId: string
  worktreeId: string
}

export interface OpenTerminalHandoff extends PendingTerminalTarget {
  /** Stable key so repeated reads (e.g. StrictMode effect replay) stay idempotent. */
  handoffId: string
}

let pendingTerminalTarget: OpenTerminalHandoff | null = null
let handoffSequence = 0

function nextHandoffId(): string {
  handoffSequence += 1
  return `terminal-handoff-${handoffSequence}`
}

/** Hand a worktree selection from GitWorkbench to the terminal dock tab. */
export function requestOpenTerminalForWorktree(target: PendingTerminalTarget): string {
  const handoffId = nextHandoffId()
  pendingTerminalTarget = { ...target, handoffId }
  return handoffId
}

/**
 * Read the pending handoff without consuming it. TerminalWorkbench re-reads
 * this across StrictMode's setup -> cleanup -> setup replay and only calls
 * consumeOpenTerminalTarget once the committed selection has been applied.
 */
export function peekOpenTerminalTarget(conversationId: string): OpenTerminalHandoff | null {
  if (!pendingTerminalTarget || pendingTerminalTarget.conversationId !== conversationId) {
    return null
  }
  return { ...pendingTerminalTarget }
}

/**
 * Confirm that the terminal applied the handoff. Only the matching handoff id
 * is consumed so a stale acknowledgement cannot clear a newer request.
 */
export function consumeOpenTerminalTarget(
  conversationId: string,
  handoffId: string,
): boolean {
  if (
    !pendingTerminalTarget ||
    pendingTerminalTarget.conversationId !== conversationId ||
    pendingTerminalTarget.handoffId !== handoffId
  ) {
    return false
  }
  pendingTerminalTarget = null
  return true
}

/** Drop a pending handoff after an explicit user override. */
export function clearOpenTerminalTarget(conversationId: string, handoffId?: string): boolean {
  if (
    !pendingTerminalTarget ||
    pendingTerminalTarget.conversationId !== conversationId ||
    (handoffId !== undefined && pendingTerminalTarget.handoffId !== handoffId)
  ) {
    return false
  }
  pendingTerminalTarget = null
  return true
}

/** Drop a handoff left behind by another conversation so it cannot resurface later. */
export function clearOpenTerminalTargetsExcept(conversationId: string): void {
  if (pendingTerminalTarget && pendingTerminalTarget.conversationId !== conversationId) {
    pendingTerminalTarget = null
  }
}
