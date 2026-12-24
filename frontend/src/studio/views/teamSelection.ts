import { useSyncExternalStore } from 'react'

export interface TeamSelection {
  conversationId: string
  nodeKey: string
}

export const TEAM_NODE_PROJECT_PREFIX = 'project:'

let selection: TeamSelection | null = null
const listeners = new Set<() => void>()

function emit(): void {
  for (const listener of listeners) listener()
}

function subscribe(listener: () => void): () => void {
  listeners.add(listener)
  return () => listeners.delete(listener)
}

function getSnapshot(): TeamSelection | null {
  return selection
}

export function selectTeamNode(conversationId: string, nodeKey: string): void {
  if (selection?.conversationId === conversationId && selection.nodeKey === nodeKey) return
  selection = { conversationId, nodeKey }
  emit()
}

export function clearTeamSelection(conversationId?: string): void {
  if (!selection) return
  if (conversationId && selection.conversationId !== conversationId) return
  selection = null
  emit()
}

export function useTeamSelection(): TeamSelection | null {
  return useSyncExternalStore(subscribe, getSnapshot, getSnapshot)
}

export function projectNodeKey(projectId: string): string {
  return `${TEAM_NODE_PROJECT_PREFIX}${projectId}`
}
