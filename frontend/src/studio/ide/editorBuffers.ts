import type { WorkspaceEntry, WorkspaceErrorInfo, WorkspaceFile, WorkspaceInfo, WorkspaceTree } from './workspaceApi'

export interface OpenTab {
  path: string
  content: string
  savedContent: string
  sha256: string
  size: number
  loading: boolean
  saving: boolean
  savedAt: string | null
  error: WorkspaceErrorInfo | null
}

export function tabFromFile(file: WorkspaceFile): OpenTab {
  return {
    path: file.path,
    content: file.content,
    savedContent: file.content,
    sha256: file.sha256,
    size: file.size,
    loading: false,
    saving: false,
    savedAt: null,
    error: null,
  }
}

export interface DirState {
  entries: WorkspaceEntry[]
  truncated: boolean
  loaded: boolean
  loading: boolean
  error: string | null
}

export interface ProjectWorkspaceState {
  workspace: WorkspaceInfo
  dirs: Record<string, DirState>
  expanded: Record<string, boolean>
  tabs: OpenTab[]
  activePath: string | null
}

export function hasUnsavedChanges(tab: OpenTab): boolean {
  return !tab.loading && tab.content !== tab.savedContent
}

export function checkoutLabel(workspace: WorkspaceInfo) {
  return [workspace.projectCode, workspace.branch, rootKindLabel(workspace.rootKind)].filter(Boolean).join(' · ')
}

export function rootKindLabel(kind: WorkspaceInfo['rootKind'] | 'unavailable') {
  if (kind === 'unavailable') return '工作树不可用'
  if (kind === 'linked') return '会话工作树'
  if (kind === 'fork') return '派生工作树'
  if (kind === 'space') return '空间工作树'
  return '主工作树'
}

type Listener = () => void

// One document set per conversation and physical checkout. Async requests keep
// their original buffer even if a different conversation has since mounted.
export class EditorBuffer {
  private state: ProjectWorkspaceState
  private readonly listeners = new Set<Listener>()
  readonly models = new Map<string, { dispose: () => void }>()

  readonly conversationId: string
  readonly workspace: WorkspaceInfo
  private readonly notifyDirty: Listener

  constructor(conversationId: string, workspace: WorkspaceInfo, notifyDirty: Listener) {
    this.conversationId = conversationId
    this.workspace = workspace
    this.notifyDirty = notifyDirty
    this.state = { workspace, tabs: [], activePath: null, dirs: {}, expanded: {} }
  }

  getState = () => this.state

  subscribe = (listener: Listener) => {
    this.listeners.add(listener)
    return () => { this.listeners.delete(listener) }
  }

  get dirtyCount() {
    return this.state.tabs.filter(hasUnsavedChanges).length
  }

  update = (projectId: string, updater: (state: ProjectWorkspaceState) => ProjectWorkspaceState) => {
    if (projectId !== this.workspace.projectId) return
    const next = updater(this.state)
    if (next === this.state || next.workspace.locationId !== this.workspace.locationId) return
    const previousCount = this.dirtyCount
    this.state = next
    for (const listener of this.listeners) listener()
    if (this.dirtyCount !== previousCount) this.notifyDirty()
  }

  refreshRoot(tree: WorkspaceTree) {
    this.update(tree.workspace.projectId, (state) => ({
      ...state,
      workspace: tree.workspace,
      dirs: {
        ...state.dirs,
        '': { entries: tree.entries, truncated: tree.truncated, loaded: true, loading: false, error: null },
      },
    }))
  }

  releaseModels(keep: Set<string>) {
    for (const [file, model] of this.models) {
      if (keep.has(file)) continue
      this.models.delete(file)
      model.dispose()
    }
  }
}

// Keep file bodies in the current Studio instance only. Never persist source
// code to browser storage or mix a file with a namesake in a different tree.
export class EditorBuffers {
  private readonly buffers = new Map<string, EditorBuffer>()
  private readonly listeners = new Set<Listener>()

  subscribe = (listener: Listener) => {
    this.listeners.add(listener)
    return () => { this.listeners.delete(listener) }
  }

  getDirtyCount = (conversationId?: string) => {
    let count = 0
    for (const buffer of this.buffers.values()) {
      if (!conversationId || buffer.conversationId === conversationId) count += buffer.dirtyCount
    }
    return count
  }

  private notify = () => {
    for (const listener of this.listeners) listener()
  }

  open(conversationId: string, tree: WorkspaceTree): EditorBuffer {
    const key = conversationId + ':' + tree.workspace.locationId
    let buffer = this.buffers.get(key)
    if (!buffer) {
      buffer = new EditorBuffer(conversationId, tree.workspace, this.notify)
      this.buffers.set(key, buffer)
    }
    buffer.refreshRoot(tree)
    return buffer
  }

  unsaved(conversationId?: string) {
    return Array.from(this.buffers.values()).filter((buffer) =>
      (!conversationId || buffer.conversationId === conversationId) && buffer.dirtyCount > 0,
    )
  }

  closeConversation(conversationId: string) {
    for (const [key, buffer] of this.buffers) {
      if (buffer.conversationId !== conversationId || buffer.dirtyCount > 0) continue
      buffer.releaseModels(new Set())
      this.buffers.delete(key)
    }
  }
}
