import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type ComponentType,
  type KeyboardEvent as ReactKeyboardEvent,
} from 'react'
import {
  AlertTriangle,
  ChevronDown,
  ChevronRight,
  CircleAlert,
  FileCode,
  FileText,
  Folder,
  FolderOpen,
  GitBranch,
  LoaderCircle,
  RefreshCw,
  RotateCcw,
  Save,
  Search,
  X,
} from 'lucide-react'
import type { EditorProps } from '@monaco-editor/react'
import type * as MonacoApi from 'monaco-editor'
import { useStudio } from '../store'
import {
  NoConversation,
  Notice,
  ProjectSelect,
  useConversationProjection,
  useProjectSelection,
  useToolProjects,
  useToolToast,
} from '../tools/shared'
import {
  listWorkspaceTree,
  readWorkspaceFile,
  saveWorkspaceFile,
  searchWorkspaceFiles,
  workspaceErrorInfo,
  type WorkspaceEntry,
  type WorkspaceErrorInfo,
  type WorkspaceInfo,
  type WorkspaceSearchItem,
} from './workspaceApi'
import './editor.css'

type Monaco = typeof MonacoApi

interface MonacoRuntime {
  Editor: ComponentType<EditorProps>
  monaco: Monaco
}

interface WorkerModule {
  default: new () => Worker
}

interface ReactMonacoModule {
  Editor: ComponentType<EditorProps>
  loader?: { config: (config: { monaco: Monaco }) => void }
}

let runtimePromise: Promise<MonacoRuntime> | null = null
let themesDefined = false

function defineMatrixThemes(monaco: Monaco): void {
  if (themesDefined) return
  themesDefined = true
  monaco.editor.defineTheme('matrix-dark', {
    base: 'vs-dark',
    inherit: true,
    rules: [
      { token: 'comment', foreground: '7d8893', fontStyle: 'italic' },
      { token: 'keyword', foreground: 'bb9aff' },
      { token: 'string', foreground: '9fd88a' },
      { token: 'number', foreground: 'f2bd72' },
      { token: 'type', foreground: '73baff' },
      { token: 'type.identifier', foreground: '73baff' },
      { token: 'delimiter', foreground: 'a5aeb9' },
      { token: 'tag', foreground: '73baff' },
      { token: 'attribute.name', foreground: 'f2bd72' },
      { token: 'metatag', foreground: 'bb9aff' },
      { token: 'variable', foreground: 'ced3d9' },
    ],
    colors: {
      'editor.background': '#15181b',
      'editor.foreground': '#ced3d9',
      'editorLineNumber.foreground': '#56606b',
      'editorLineNumber.activeForeground': '#a5aeb9',
      'editorCursor.foreground': '#c0f868',
      'editor.selectionBackground': '#3b4d2a',
      'editor.inactiveSelectionBackground': '#2b3527',
      'editor.selectionHighlightBackground': '#33452a88',
      'editor.lineHighlightBackground': '#1b1f23',
      'editor.lineHighlightBorder': '#00000000',
      'editorIndentGuide.background1': '#292d31',
      'editorIndentGuide.activeBackground1': '#3b4149',
      'editorGutter.background': '#15181b',
      'editorWidget.background': '#1b1f23',
      'editorWidget.border': '#343a40',
      'editorBracketMatch.background': '#33452a66',
      'editorBracketMatch.border': '#6d8f4e',
      'scrollbarSlider.background': '#3b414955',
      'scrollbarSlider.hoverBackground': '#3b414988',
      'scrollbarSlider.activeBackground': '#4a525c99',
      'editorError.foreground': '#ff8d8d',
      'editorWarning.foreground': '#f2bd72',
      'editorInfo.foreground': '#73baff',
    },
  })
  monaco.editor.defineTheme('matrix-light', {
    base: 'vs',
    inherit: true,
    rules: [
      { token: 'comment', foreground: '6b7683', fontStyle: 'italic' },
      { token: 'keyword', foreground: '7145ca' },
      { token: 'string', foreground: '2c6a13' },
      { token: 'number', foreground: '9c5006' },
      { token: 'type', foreground: '166cc0' },
      { token: 'type.identifier', foreground: '166cc0' },
      { token: 'delimiter', foreground: '5d6673' },
      { token: 'tag', foreground: '166cc0' },
      { token: 'attribute.name', foreground: '9c5006' },
      { token: 'metatag', foreground: '7145ca' },
      { token: 'variable', foreground: '384454' },
    ],
    colors: {
      'editor.background': '#f7f8fa',
      'editor.foreground': '#384454',
      'editorLineNumber.foreground': '#8b95a1',
      'editorLineNumber.activeForeground': '#19212b',
      'editorCursor.foreground': '#367716',
      'editor.selectionBackground': '#d7e8c8',
      'editor.inactiveSelectionBackground': '#e6f0dc',
      'editor.selectionHighlightBackground': '#dceecb88',
      'editor.lineHighlightBackground': '#eef1f5',
      'editor.lineHighlightBorder': '#00000000',
      'editorIndentGuide.background1': '#e1e6eb',
      'editorIndentGuide.activeBackground1': '#c3ccd5',
      'editorGutter.background': '#f7f8fa',
      'editorWidget.background': '#ffffff',
      'editorWidget.border': '#d5dce3',
      'editorBracketMatch.background': '#dceecb88',
      'editorBracketMatch.border': '#6f9a46',
      'scrollbarSlider.background': '#c4cbd355',
      'scrollbarSlider.hoverBackground': '#aeb8c388',
      'scrollbarSlider.activeBackground': '#9aa6b299',
      'editorError.foreground': '#b52d3f',
      'editorWarning.foreground': '#9c5006',
      'editorInfo.foreground': '#166cc0',
    },
  })
}

/** Loads Monaco, its workers and language grammars only after a file is opened. */
function loadMonacoRuntime(): Promise<MonacoRuntime> {
  if (runtimePromise) return runtimePromise
  runtimePromise = (async () => {
    const [editorWorker, jsonWorker, cssWorker, htmlWorker, tsWorker, monacoModule, reactMonaco] =
      await Promise.all([
        import('monaco-editor/editor/editor.worker?worker') as Promise<WorkerModule>,
        import('monaco-editor/language/json/json.worker?worker') as Promise<WorkerModule>,
        import('monaco-editor/language/css/css.worker?worker') as Promise<WorkerModule>,
        import('monaco-editor/language/html/html.worker?worker') as Promise<WorkerModule>,
        import('monaco-editor/language/typescript/ts.worker?worker') as Promise<WorkerModule>,
        import('monaco-editor'),
        import('@monaco-editor/react'),
      ])
    const workerHost = globalThis as unknown as {
      MonacoEnvironment?: { getWorker: (_moduleId: string, label: string) => Worker }
    }
    workerHost.MonacoEnvironment = {
      getWorker: (_moduleId, label) => {
        if (label === 'json') return new jsonWorker.default()
        if (label === 'css' || label === 'scss' || label === 'less') return new cssWorker.default()
        if (label === 'html' || label === 'handlebars' || label === 'razor') {
          return new htmlWorker.default()
        }
        if (label === 'typescript' || label === 'javascript') return new tsWorker.default()
        return new editorWorker.default()
      },
    }
    const monaco = monacoModule as unknown as Monaco
    const reactModule = reactMonaco as unknown as ReactMonacoModule
    reactModule.loader?.config({ monaco })
    defineMatrixThemes(monaco)
    return { Editor: reactModule.Editor, monaco }
  })().catch((error) => {
    runtimePromise = null
    throw error
  })
  return runtimePromise
}

function isReducedMotion(): boolean {
  if (typeof document === 'undefined') return true
  if (document.documentElement.hasAttribute('data-reduce-motion')) return true
  try {
    return Boolean(window.matchMedia?.('(prefers-reduced-motion: reduce)').matches)
  } catch {
    return false
  }
}

function useReducedMotion(): boolean {
  const [reduced, setReduced] = useState<boolean>(isReducedMotion)
  useEffect(() => {
    const update = () => setReduced(isReducedMotion())
    update()
    const observer = new MutationObserver(update)
    observer.observe(document.documentElement, {
      attributes: true,
      attributeFilter: ['data-reduce-motion'],
    })
    const media = window.matchMedia?.('(prefers-reduced-motion: reduce)')
    media?.addEventListener('change', update)
    return () => {
      observer.disconnect()
      media?.removeEventListener('change', update)
    }
  }, [])
  return reduced
}

const EXTENSION_LANGUAGES: Record<string, string> = {
  ts: 'typescript',
  tsx: 'typescript',
  mts: 'typescript',
  cts: 'typescript',
  js: 'javascript',
  jsx: 'javascript',
  mjs: 'javascript',
  cjs: 'javascript',
  json: 'json',
  jsonc: 'json',
  md: 'markdown',
  mdx: 'markdown',
  css: 'css',
  scss: 'scss',
  sass: 'scss',
  less: 'less',
  html: 'html',
  htm: 'html',
  vue: 'html',
  svelte: 'html',
  xml: 'xml',
  yml: 'yaml',
  yaml: 'yaml',
  toml: 'ini',
  ini: 'ini',
  cfg: 'ini',
  conf: 'ini',
  properties: 'ini',
  py: 'python',
  pyi: 'python',
  rb: 'ruby',
  php: 'php',
  go: 'go',
  rs: 'rust',
  java: 'java',
  kt: 'kotlin',
  kts: 'kotlin',
  scala: 'scala',
  c: 'c',
  h: 'c',
  cc: 'cpp',
  cpp: 'cpp',
  cxx: 'cpp',
  hpp: 'cpp',
  cs: 'csharp',
  fs: 'fsharp',
  swift: 'swift',
  lua: 'lua',
  dart: 'dart',
  sql: 'sql',
  graphql: 'graphql',
  gql: 'graphql',
  sh: 'shell',
  bash: 'shell',
  zsh: 'shell',
  ps1: 'powershell',
  psm1: 'powershell',
  bat: 'bat',
  cmd: 'bat',
}

function fileNameOf(filePath: string): string {
  const index = filePath.lastIndexOf('/')
  return index >= 0 ? filePath.slice(index + 1) : filePath
}

function languageForPath(filePath: string): string {
  const base = fileNameOf(filePath).toLowerCase()
  if (base === 'dockerfile' || base === 'containerfile') return 'dockerfile'
  const dot = base.lastIndexOf('.')
  if (dot < 0) return 'plaintext'
  return EXTENSION_LANGUAGES[base.slice(dot + 1)] ?? 'plaintext'
}

function isCodeLike(filePath: string): boolean {
  const language = languageForPath(filePath)
  return language !== 'plaintext' && language !== 'markdown' && language !== 'ini'
}

function formatSize(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes < 0) return '0 B'
  if (bytes < 1024) return `${bytes} B`
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(bytes < 10 * 1024 ? 1 : 0)} KB`
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`
}

function countLines(content: string): number {
  if (!content) return 0
  let lines = 1
  for (let index = 0; index < content.length; index += 1) {
    if (content.charCodeAt(index) === 10) lines += 1
  }
  return lines
}

function formatClock(iso: string): string {
  const date = new Date(iso)
  if (Number.isNaN(date.getTime())) return ''
  return date.toLocaleTimeString('zh-CN', { hour12: false, hour: '2-digit', minute: '2-digit', second: '2-digit' })
}

function modelPathFor(projectId: string, filePath: string): string {
  const encodedPath = filePath.split('/').map(encodeURIComponent).join('/')
  return `matrix://workspace/${encodeURIComponent(projectId)}/${encodedPath}`
}

interface OpenTab {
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

interface DirState {
  entries: WorkspaceEntry[]
  truncated: boolean
  loaded: boolean
  loading: boolean
  error: string | null
}

interface ProjectWorkspaceState {
  workspace: WorkspaceInfo | null
  dirs: Record<string, DirState>
  expanded: Record<string, boolean>
  tabs: OpenTab[]
  activePath: string | null
}

interface SearchState {
  loading: boolean
  error: string | null
  items: WorkspaceSearchItem[]
  truncated: boolean
}

interface OpenFailure {
  path: string
  info: WorkspaceErrorInfo
}

function emptyProjectState(): ProjectWorkspaceState {
  return { workspace: null, dirs: {}, expanded: {}, tabs: [], activePath: null }
}

function emptyDirState(): DirState {
  return { entries: [], truncated: false, loaded: false, loading: false, error: null }
}

function localUnsupportedError(filePath: string): WorkspaceErrorInfo {
  return {
    title: '不支持的文件类型',
    message: `文件 ${filePath} 不在允许编辑的文本/代码文件类型列表中，无法在编辑器中打开。`,
    diagnostic: 'extension_not_allowed',
    conflict: false,
    code: null,
    status: null,
    reason: 'extension_not_allowed',
  }
}

function IssueNotice({
  info,
  onReload,
  onRetry,
  onDiscard,
  onDismiss,
}: {
  info: WorkspaceErrorInfo
  onReload?: () => void
  onRetry?: () => void
  onDiscard?: () => void
  onDismiss?: () => void
}) {
  const Icon = info.conflict ? AlertTriangle : CircleAlert
  return (
    <div
      className={`ide-notice ${info.conflict ? 'is-warn' : 'is-error'}`}
      role="alert"
      aria-live="assertive"
    >
      <Icon size={15} aria-hidden="true" />
      <div className="ide-notice__body">
        <strong>{info.title}</strong>
        <span>{info.message}</span>
        {info.diagnostic ? <small className="ide-notice__diag">{info.diagnostic}</small> : null}
      </div>
      <div className="ide-notice__actions">
        {onReload ? (
          <button type="button" className="mt-btn" onClick={onReload}>
            <RefreshCw size={13} aria-hidden="true" />
            <span>重新加载</span>
          </button>
        ) : null}
        {onRetry ? (
          <button type="button" className="mt-btn" onClick={onRetry}>
            <RefreshCw size={13} aria-hidden="true" />
            <span>重试</span>
          </button>
        ) : null}
        {onDiscard ? (
          <button type="button" className="mt-btn" onClick={onDiscard}>
            <RotateCcw size={13} aria-hidden="true" />
            <span>放弃更改</span>
          </button>
        ) : null}
        {onDismiss ? (
          <button
            type="button"
            className="icon ide-notice__close"
            onClick={onDismiss}
            aria-label="关闭提示"
            title="关闭提示"
          >
            <X size={14} aria-hidden="true" />
          </button>
        ) : null}
      </div>
    </div>
  )
}

interface TreeProps {
  depth: number
  entries: WorkspaceEntry[]
  dirs: Record<string, DirState>
  expanded: Record<string, boolean>
  activePath: string | null
  openPaths: Set<string>
  dirtyPaths: Set<string>
  onToggleDir: (dirPath: string) => void
  onOpenFile: (entry: WorkspaceEntry) => void
  onRetryDir: (dirPath: string) => void
}

function IdeTree({
  depth,
  entries,
  dirs,
  expanded,
  activePath,
  openPaths,
  dirtyPaths,
  onToggleDir,
  onOpenFile,
  onRetryDir,
}: TreeProps) {
  return (
    <ul className="ide-tree" role={depth === 0 ? 'tree' : 'group'} aria-label={depth === 0 ? '工作树文件' : undefined}>
      {entries.map((entry) => {
        const padding = { paddingLeft: `${8 + depth * 13}px` }
        if (entry.kind === 'directory') {
          const open = expanded[entry.path] === true
          const dirState = dirs[entry.path]
          return (
            <li key={entry.path} role="none">
              <button
                type="button"
                role="treeitem"
                className="ide-tree-row is-dir"
                style={padding}
                aria-expanded={open}
                title={entry.path}
                onClick={() => onToggleDir(entry.path)}
              >
                {open ? (
                  <ChevronDown size={13} aria-hidden="true" />
                ) : (
                  <ChevronRight size={13} aria-hidden="true" />
                )}
                {open ? (
                  <FolderOpen size={14} aria-hidden="true" />
                ) : (
                  <Folder size={14} aria-hidden="true" />
                )}
                <span className="ellipsis">{entry.name}</span>
              </button>
              {open ? (
                <div role="group">
                  {!dirState || (!dirState.loaded && dirState.loading) ? (
                    <div className="ide-tree-state is-nested" role="status">
                      <LoaderCircle size={13} className="mt-spin" aria-hidden="true" />
                      <span>读取中…</span>
                    </div>
                  ) : dirState.error && !dirState.loaded ? (
                    <div className="ide-tree-state is-nested is-error" role="alert">
                      <span>{dirState.error}</span>
                      <button type="button" className="mt-btn" onClick={() => onRetryDir(entry.path)}>
                        重试
                      </button>
                    </div>
                  ) : (
                    <>
                      {dirState.error ? (
                        <div className="ide-tree-state is-nested is-error" role="alert">
                          <span>{dirState.error}</span>
                          <button type="button" className="mt-btn" onClick={() => onRetryDir(entry.path)}>
                            重试
                          </button>
                        </div>
                      ) : null}
                      {dirState.entries.length === 0 ? (
                        <div className="ide-tree-empty" style={padding}>
                          空目录
                        </div>
                      ) : (
                        <IdeTree
                          depth={depth + 1}
                          entries={dirState.entries}
                          dirs={dirs}
                          expanded={expanded}
                          activePath={activePath}
                          openPaths={openPaths}
                          dirtyPaths={dirtyPaths}
                          onToggleDir={onToggleDir}
                          onOpenFile={onOpenFile}
                          onRetryDir={onRetryDir}
                        />
                      )}
                      {dirState.truncated ? (
                        <div className="ide-tree-truncated" style={padding}>
                          条目过多，仅显示前 400 项
                        </div>
                      ) : null}
                    </>
                  )}
                </div>
              ) : null}
            </li>
          )
        }
        const active = activePath === entry.path
        const unsupported = entry.supported === false
        const FileIcon = isCodeLike(entry.path) ? FileCode : FileText
        return (
          <li key={entry.path} role="none">
            <button
              type="button"
              role="treeitem"
              className={`ide-tree-row is-file${active ? ' is-active' : ''}${unsupported ? ' is-unsupported' : ''}${openPaths.has(entry.path) ? ' is-open' : ''}`}
              style={padding}
              aria-current={active ? 'true' : undefined}
              title={unsupported ? `${entry.path} · 不支持在编辑器中打开` : entry.path}
              onClick={() => onOpenFile(entry)}
            >
              <FileIcon size={14} aria-hidden="true" />
              <span className="ellipsis">{entry.name}</span>
              {dirtyPaths.has(entry.path) ? (
                <span className="ide-dirty-dot" aria-label="未保存" title="未保存" />
              ) : null}
            </button>
          </li>
        )
      })}
    </ul>
  )
}

function EditorPanel({ conversationId }: { conversationId: string }) {
  const projection = useConversationProjection(conversationId)
  const projects = useToolProjects(projection)
  const [projectId, selectProject] = useProjectSelection(projects)
  const toast = useToolToast()
  const theme = useStudio((state) => state.theme)
  const reducedMotion = useReducedMotion()
  const replayReadOnly = projection?.replay?.mode === 'replay'

  const [projectStates, setProjectStates] = useState<Record<string, ProjectWorkspaceState>>({})
  const [fileError, setFileError] = useState<OpenFailure | null>(null)
  const [searchQuery, setSearchQuery] = useState('')
  const [search, setSearch] = useState<SearchState>({ loading: false, error: null, items: [], truncated: false })
  const [runtime, setRuntime] = useState<MonacoRuntime | null>(null)
  const [runtimeError, setRuntimeError] = useState<string | null>(null)
  const [runtimeAttempt, setRuntimeAttempt] = useState(0)

  const projectStatesRef = useRef(projectStates)
  projectStatesRef.current = projectStates
  const loadedDirRef = useRef(new Set<string>())
  const inflightDirRef = useRef(new Set<string>())
  const openingRef = useRef(new Set<string>())
  const savingRef = useRef(new Set<string>())
  const reloadingRef = useRef(new Set<string>())
  const searchSeqRef = useRef(0)
  const searchInputRef = useRef<HTMLInputElement | null>(null)
  const saveRef = useRef<() => void>(() => {})

  const updateProject = useCallback(
    (pid: string, updater: (state: ProjectWorkspaceState) => ProjectWorkspaceState) => {
      setProjectStates((previous) => {
        const current = previous[pid] ?? emptyProjectState()
        const next = updater(current)
        if (next === current && previous[pid]) return previous
        return { ...previous, [pid]: next }
      })
    },
    [],
  )

  const patchTab = useCallback(
    (pid: string, filePath: string, update: Partial<OpenTab>) => {
      updateProject(pid, (state) => {
        let changed = false
        const tabs = state.tabs.map((tab) => {
          if (tab.path !== filePath) return tab
          changed = true
          return { ...tab, ...update }
        })
        return changed ? { ...state, tabs } : state
      })
    },
    [updateProject],
  )

  const loadDirectory = useCallback(
    async (pid: string, dirPath: string, force = false) => {
      const key = `${pid}\u0000${dirPath}`
      if (inflightDirRef.current.has(key)) return
      if (!force && loadedDirRef.current.has(key)) return
      inflightDirRef.current.add(key)
      updateProject(pid, (state) => {
        const existing = state.dirs[dirPath] ?? emptyDirState()
        return {
          ...state,
          dirs: { ...state.dirs, [dirPath]: { ...existing, loading: true, error: null } },
        }
      })
      try {
        const listing = await listWorkspaceTree(conversationId, pid, dirPath)
        loadedDirRef.current.add(key)
        updateProject(pid, (state) => ({
          ...state,
          workspace: listing.workspace,
          dirs: {
            ...state.dirs,
            [dirPath]: {
              entries: listing.entries,
              truncated: listing.truncated,
              loaded: true,
              loading: false,
              error: null,
            },
          },
        }))
      } catch (error) {
        const info = workspaceErrorInfo(error)
        updateProject(pid, (state) => {
          const existing = state.dirs[dirPath] ?? emptyDirState()
          return {
            ...state,
            dirs: {
              ...state.dirs,
              [dirPath]: {
                ...existing,
                loading: false,
                error: info.diagnostic
                  ? `${info.title}：${info.message}（${info.diagnostic}）`
                  : `${info.title}：${info.message}`,
              },
            },
          }
        })
      } finally {
        inflightDirRef.current.delete(key)
      }
    },
    [conversationId, updateProject],
  )

  // Reset transient UI when switching the selected project workspace.
  useEffect(() => {
    setFileError(null)
    setSearchQuery('')
    setSearch({ loading: false, error: null, items: [], truncated: false })
    searchSeqRef.current += 1
    if (!projectId) return
    void loadDirectory(projectId, '')
  }, [projectId, loadDirectory])

  // Debounced file search / quick open.
  useEffect(() => {
    const trimmed = searchQuery.trim()
    const seq = ++searchSeqRef.current
    if (!projectId || !trimmed) {
      setSearch({ loading: false, error: null, items: [], truncated: false })
      return
    }
    setSearch((previous) => ({ ...previous, loading: true, error: null }))
    const timer = window.setTimeout(() => {
      void searchWorkspaceFiles(conversationId, projectId, trimmed, 40)
        .then((result) => {
          if (seq !== searchSeqRef.current) return
          setSearch({ loading: false, error: null, items: result.items, truncated: result.truncated })
        })
        .catch((error) => {
          if (seq !== searchSeqRef.current) return
          const info = workspaceErrorInfo(error)
          setSearch({
            loading: false,
            error: info.diagnostic
              ? `${info.title}：${info.message}（${info.diagnostic}）`
              : `${info.title}：${info.message}`,
            items: [],
            truncated: false,
          })
        })
    }, 180)
    return () => window.clearTimeout(timer)
  }, [conversationId, projectId, searchQuery])

  const openFile = useCallback(
    async (pid: string, requestedPath: string) => {
      const existing = projectStatesRef.current[pid]?.tabs.some((tab) => tab.path === requestedPath)
      if (existing) {
        updateProject(pid, (state) =>
          state.activePath === requestedPath ? state : { ...state, activePath: requestedPath },
        )
        setFileError(null)
        return
      }
      const openKey = `${pid}\u0000${requestedPath}`
      if (openingRef.current.has(openKey)) return
      openingRef.current.add(openKey)
      setFileError(null)
      updateProject(pid, (state) => ({
        ...state,
        activePath: requestedPath,
        tabs: [
          ...state.tabs,
          {
            path: requestedPath,
            content: '',
            savedContent: '',
            sha256: '',
            size: 0,
            loading: true,
            saving: false,
            savedAt: null,
            error: null,
          },
        ],
      }))
      try {
        const file = await readWorkspaceFile(conversationId, pid, requestedPath)
        updateProject(pid, (state) => ({
          ...state,
          workspace: file.workspace,
          tabs: state.tabs.map((tab) =>
            tab.path === requestedPath
              ? {
                  ...tab,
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
              : tab,
          ),
        }))
      } catch (error) {
        setFileError({ path: requestedPath, info: workspaceErrorInfo(error) })
        updateProject(pid, (state) => {
          const index = state.tabs.findIndex((tab) => tab.path === requestedPath)
          const remaining = state.tabs.filter((tab) => tab.path !== requestedPath)
          let activePath = state.activePath
          if (activePath === requestedPath) {
            const fallback = remaining[Math.min(Math.max(index, 0), remaining.length - 1)]
            activePath = fallback?.path ?? null
          }
          return { ...state, tabs: remaining, activePath }
        })
      } finally {
        openingRef.current.delete(openKey)
      }
    },
    [conversationId, updateProject],
  )

  const openTreeEntry = useCallback(
    (pid: string, entry: WorkspaceEntry) => {
      if (entry.kind !== 'file') return
      if (entry.supported === false) {
        setFileError({ path: entry.path, info: localUnsupportedError(entry.path) })
        return
      }
      void openFile(pid, entry.path)
    },
    [openFile],
  )

  const toggleDirectory = useCallback(
    (pid: string, dirPath: string) => {
      const currentlyOpen = projectStatesRef.current[pid]?.expanded[dirPath] === true
      updateProject(pid, (state) => ({
        ...state,
        expanded: { ...state.expanded, [dirPath]: !currentlyOpen },
      }))
      if (!currentlyOpen) void loadDirectory(pid, dirPath)
    },
    [loadDirectory, updateProject],
  )

  const retryDirectory = useCallback(
    (pid: string, dirPath: string) => {
      void loadDirectory(pid, dirPath, true)
    },
    [loadDirectory],
  )

  const closeTab = useCallback(
    (pid: string, filePath: string) => {
      const tab = projectStatesRef.current[pid]?.tabs.find((entry) => entry.path === filePath)
      if (!tab) return
      if (!tab.loading && tab.content !== tab.savedContent) {
        const confirmed =
          typeof window === 'undefined'
            ? true
            : window.confirm(`“${filePath}”有未保存的更改，仍要关闭吗？`)
        if (!confirmed) return
      }
      updateProject(pid, (state) => {
        const index = state.tabs.findIndex((entry) => entry.path === filePath)
        if (index < 0) return state
        const remaining = state.tabs.filter((entry) => entry.path !== filePath)
        let activePath = state.activePath
        if (activePath === filePath) {
          const fallback = remaining[Math.min(index, remaining.length - 1)]
          activePath = fallback?.path ?? null
        }
        return { ...state, tabs: remaining, activePath }
      })
    },
    [updateProject],
  )

  const changeTabContent = useCallback(
    (pid: string, filePath: string, value: string) => {
      if (replayReadOnly) return
      updateProject(pid, (state) => {
        let changed = false
        const tabs = state.tabs.map((tab) => {
          if (tab.path !== filePath || tab.loading || tab.content === value) return tab
          changed = true
          return { ...tab, content: value }
        })
        return changed ? { ...state, tabs } : state
      })
    },
    [replayReadOnly, updateProject],
  )

  const reloadTab = useCallback(
    async (pid: string, filePath: string) => {
      const tab = projectStatesRef.current[pid]?.tabs.find((entry) => entry.path === filePath)
      if (!tab || tab.loading || tab.saving) return
      const reloadKey = `${pid}\u0000${filePath}`
      if (reloadingRef.current.has(reloadKey)) return
      if (!tab.error && tab.content !== tab.savedContent) {
        const confirmed =
          typeof window === 'undefined'
            ? true
            : window.confirm(`重新加载会丢弃“${filePath}”未保存的更改，继续吗？`)
        if (!confirmed) return
      }
      reloadingRef.current.add(reloadKey)
      patchTab(pid, filePath, { loading: true, error: null })
      try {
        const file = await readWorkspaceFile(conversationId, pid, filePath)
        updateProject(pid, (state) => ({
          ...state,
          workspace: file.workspace,
          tabs: state.tabs.map((entry) =>
            entry.path === filePath
              ? {
                  ...entry,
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
              : entry,
          ),
        }))
      } catch (error) {
        patchTab(pid, filePath, { loading: false, error: workspaceErrorInfo(error) })
      } finally {
        reloadingRef.current.delete(reloadKey)
      }
    },
    [conversationId, patchTab, updateProject],
  )

  const discardTabChanges = useCallback(
    (pid: string, filePath: string) => {
      updateProject(pid, (state) => ({
        ...state,
        tabs: state.tabs.map((tab) =>
          tab.path === filePath ? { ...tab, content: tab.savedContent, error: null } : tab,
        ),
      }))
    },
    [updateProject],
  )

  const saveTab = useCallback(
    async (pid: string, filePath: string) => {
      if (replayReadOnly) return
      const tab = projectStatesRef.current[pid]?.tabs.find((entry) => entry.path === filePath)
      if (!tab || tab.loading || tab.saving) return
      if (tab.content === tab.savedContent) return
      const lockKey = `${pid}\u0000${filePath}`
      if (savingRef.current.has(lockKey)) return
      savingRef.current.add(lockKey)
      const snapshot = tab.content
      patchTab(pid, filePath, { saving: true, error: null })
      try {
        const result = await saveWorkspaceFile(conversationId, pid, filePath, snapshot, tab.sha256)
        updateProject(pid, (state) => ({
          ...state,
          workspace: result.workspace,
          tabs: state.tabs.map((entry) =>
            entry.path === filePath
              ? {
                  ...entry,
                  saving: false,
                  savedContent: snapshot,
                  sha256: result.sha256,
                  size: result.size,
                  savedAt: result.savedAt,
                  error: null,
                }
              : entry,
          ),
        }))
        toast.success('文件已保存', `${filePath} · ${formatSize(result.bytes)}`)
      } catch (error) {
        const info = workspaceErrorInfo(error)
        patchTab(pid, filePath, { saving: false, error: info })
        toast.error(info.conflict ? '保存冲突，草稿已保留' : '保存失败', info.message)
      } finally {
        savingRef.current.delete(lockKey)
      }
    },
    [conversationId, patchTab, replayReadOnly, toast, updateProject],
  )

  const forceReloadTree = useCallback(() => {
    if (!projectId) return
    for (const key of Array.from(loadedDirRef.current)) {
      if (key.startsWith(`${projectId}\u0000`)) loadedDirRef.current.delete(key)
    }
    void loadDirectory(projectId, '', true)
  }, [loadDirectory, projectId])

  const projectState = projectId ? projectStates[projectId] : undefined
  const activeTab = useMemo(() => {
    if (!projectState?.activePath) return null
    return projectState.tabs.find((tab) => tab.path === projectState.activePath) ?? null
  }, [projectState])
  const openPaths = useMemo(
    () => new Set((projectState?.tabs ?? []).map((tab) => tab.path)),
    [projectState],
  )
  const dirtyPaths = useMemo(
    () =>
      new Set(
        (projectState?.tabs ?? [])
          .filter((tab) => !tab.loading && tab.content !== tab.savedContent)
          .map((tab) => tab.path),
      ),
    [projectState],
  )

  // Keep the latest save action available to keyboard shortcuts and Monaco
  // commands without re-registering them on every keystroke.
  saveRef.current = () => {
    if (!projectId || !activeTab) return
    void saveTab(projectId, activeTab.path)
  }

  const needsMonaco = Boolean(activeTab && !activeTab.loading)
  useEffect(() => {
    if (!needsMonaco || runtime) return
    let alive = true
    setRuntimeError(null)
    void loadMonacoRuntime()
      .then((loaded) => {
        if (alive) setRuntime(loaded)
      })
      .catch((error: unknown) => {
        if (!alive) return
        setRuntimeError(error instanceof Error ? error.message : '加载 Monaco 失败。')
      })
    return () => {
      alive = false
    }
  }, [needsMonaco, runtime, runtimeAttempt])

  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      if (!(event.ctrlKey || event.metaKey) || event.altKey) return
      const key = event.key.toLowerCase()
      if (key === 's') {
        if (!activeTab || activeTab.loading) return
        event.preventDefault()
        event.stopPropagation()
        saveRef.current()
      } else if (key === 'p' && !event.shiftKey) {
        event.preventDefault()
        searchInputRef.current?.focus()
        searchInputRef.current?.select()
      }
    }
    window.addEventListener('keydown', onKeyDown, true)
    return () => window.removeEventListener('keydown', onKeyDown, true)
  }, [activeTab])

  const onEditorMount = useCallback((editor: Parameters<NonNullable<EditorProps['onMount']>>[0], monaco: Monaco) => {
    editor.addCommand(monaco.KeyMod.CtrlCmd | monaco.KeyCode.KeyS, () => {
      saveRef.current()
    })
  }, [])

  const editorOptions = useMemo<EditorProps['options']>(
    () => ({
      readOnly: replayReadOnly,
      readOnlyMessage: { value: '历史回放为只读，不能编辑或保存文件。' },
      automaticLayout: true,
      fontFamily: "'IBM Plex Mono', 'SFMono-Regular', Consolas, 'Liberation Mono', Menlo, monospace",
      fontSize: 13,
      lineHeight: 20,
      fontLigatures: false,
      minimap: { enabled: false },
      scrollBeyondLastLine: false,
      smoothScrolling: !reducedMotion,
      cursorBlinking: reducedMotion ? 'solid' : 'smooth',
      cursorSmoothCaretAnimation: reducedMotion ? 'off' : 'on',
      scrollbar: { verticalScrollbarSize: 10, horizontalScrollbarSize: 10, useShadows: false },
      overviewRulerLanes: 0,
      renderLineHighlight: 'line',
      tabSize: 2,
      insertSpaces: true,
      wordWrap: 'off',
      padding: { top: 10, bottom: 10 },
      fixedOverflowWidgets: true,
      lineNumbersMinChars: 3,
      glyphMargin: false,
      renderWhitespace: 'selection',
      folding: true,
      guides: { indentation: true, bracketPairs: false },
    }),
    [reducedMotion, replayReadOnly],
  )

  const workspace = projectState?.workspace ?? null
  const rootDir = projectState?.dirs['']
  const workspaceBranch = workspace?.branch || ''
  const fileLanguage = activeTab ? languageForPath(activeTab.path) : ''
  const dirty = Boolean(activeTab && !activeTab.loading && activeTab.content !== activeTab.savedContent)
  const saving = Boolean(activeTab?.saving)
  const canSave = Boolean(
    activeTab &&
      !activeTab.loading &&
      !activeTab.saving &&
      dirty &&
      !replayReadOnly &&
      activeTab.error?.conflict !== true,
  )
  const monacoTheme = theme === 'light' ? 'matrix-light' : 'matrix-dark'

  if (projects.length === 0) {
    return (
      <div className="mt ide" aria-label="代码编辑器">
        <div className="mt-empty" role="status">
          <span className="mt-empty__icon">
            <FileCode size={22} aria-hidden="true" />
          </span>
          <strong>当前会话没有可编辑的项目</strong>
          <span>先在会话中关联项目工作树，然后即可在这里浏览、搜索、编辑并显式保存文件。</span>
        </div>
      </div>
    )
  }

  const trimmedQuery = searchQuery.trim()
  const searchActive = trimmedQuery.length > 0
  let statusText = '未打开文件'
  if (activeTab) {
    if (activeTab.loading) statusText = '正在读取…'
    else if (activeTab.saving) statusText = '正在保存…'
    else if (activeTab.error?.conflict) statusText = '保存冲突 · 草稿未写入'
    else if (dirty) statusText = '有未保存更改'
    else if (activeTab.savedAt) statusText = `已保存 ${formatClock(activeTab.savedAt)}`
    else statusText = '已保存'
  }

  const renderSidebarContent = () => {
    if (!projectId) {
      return <div className="ide-tree-state">未选择项目</div>
    }
    if (searchActive) {
      return (
        <div className="ide-search-results" role="listbox" aria-label="文件搜索结果">
          {search.loading ? (
            <div className="ide-tree-state" role="status">
              <LoaderCircle size={14} className="mt-spin" aria-hidden="true" />
              <span>正在搜索工作树…</span>
            </div>
          ) : search.error ? (
            <div className="ide-tree-state is-error" role="alert">
              <CircleAlert size={14} aria-hidden="true" />
              <span>{search.error}</span>
            </div>
          ) : search.items.length === 0 ? (
            <div className="ide-tree-state">没有匹配“{trimmedQuery}”的文本文件</div>
          ) : (
            <>
              <div className="ide-search-meta">
                {search.items.length} 个结果{search.truncated ? '（已截断）' : ''}
              </div>
              {search.items.map((item) => {
                const FileIcon = isCodeLike(item.path) ? FileCode : FileText
                return (
                  <button
                    key={item.path}
                    type="button"
                    role="option"
                    aria-selected="false"
                    className="ide-search-item"
                    title={item.path}
                    onClick={() => {
                      setSearchQuery('')
                      void openFile(projectId, item.path)
                    }}
                  >
                    <FileIcon size={14} aria-hidden="true" />
                    <span className="ide-search-item__text">
                      <strong className="ellipsis">{item.name}</strong>
                      <small className="ellipsis">{item.path}</small>
                    </span>
                    <small className="ide-search-item__size">{formatSize(item.size)}</small>
                  </button>
                )
              })}
            </>
          )}
        </div>
      )
    }
    if (!rootDir || (!rootDir.loaded && rootDir.loading)) {
      return (
        <div className="ide-tree-state" role="status">
          <LoaderCircle size={14} className="mt-spin" aria-hidden="true" />
          <span>正在读取工作树…</span>
        </div>
      )
    }
    if (rootDir.error && !rootDir.loaded) {
      return (
        <div className="ide-tree-state is-error" role="alert">
          <CircleAlert size={14} aria-hidden="true" />
          <span>{rootDir.error}</span>
          <button type="button" className="mt-btn" onClick={() => retryDirectory(projectId, '')}>
            重试
          </button>
        </div>
      )
    }
    if (rootDir.entries.length === 0) {
      return <div className="ide-tree-state">工作树为空</div>
    }
    return (
      <>
        {rootDir.error ? (
          <div className="ide-tree-inline-error" role="alert">
            <span>{rootDir.error}</span>
            <button type="button" className="mt-btn" onClick={() => retryDirectory(projectId, '')}>
              重试
            </button>
          </div>
        ) : null}
        <IdeTree
          depth={0}
          entries={rootDir.entries}
          dirs={projectState?.dirs ?? {}}
          expanded={projectState?.expanded ?? {}}
          activePath={activeTab?.path ?? null}
          openPaths={openPaths}
          dirtyPaths={dirtyPaths}
          onToggleDir={(dirPath) => toggleDirectory(projectId, dirPath)}
          onOpenFile={(entry) => openTreeEntry(projectId, entry)}
          onRetryDir={(dirPath) => retryDirectory(projectId, dirPath)}
        />
        {rootDir.truncated ? (
          <div className="ide-tree-truncated">条目过多，仅显示前 400 项</div>
        ) : null}
      </>
    )
  }

  return (
    <div className="mt ide" aria-label="代码编辑器">
      <div className="ide-bar">
        <ProjectSelect
          projects={projects}
          value={projectId}
          onChange={selectProject}
          label="项目工作树"
        />
        {workspace ? (
          <span className="ide-workspace-chip" title={`当前工作树：项目根目录 ${workspace.rootLabel}`}>
            <GitBranch size={13} aria-hidden="true" />
            <span className="ellipsis">{workspaceBranch || '工作树'}</span>
            <span className="ide-chip-sep" aria-hidden="true">/</span>
            <span className="ellipsis">{workspace.rootLabel}</span>
          </span>
        ) : projectId ? (
          <span className="ide-workspace-chip is-loading">
            <LoaderCircle size={13} className="mt-spin" aria-hidden="true" />
            <span>读取工作树…</span>
          </span>
        ) : null}
        <span className="ide-bar__spacer" />
        <button
          type="button"
          className="icon ide-icon-btn"
          onClick={() => {
            if (projectId && activeTab) void reloadTab(projectId, activeTab.path)
          }}
          disabled={!activeTab || activeTab.loading || activeTab.saving || replayReadOnly}
          title="重新加载当前文件"
          aria-label="重新加载当前文件"
        >
          <RefreshCw size={14} aria-hidden="true" />
        </button>
        <button
          type="button"
          className="mt-btn primary ide-save-btn"
          onClick={() => {
            if (projectId && activeTab) void saveTab(projectId, activeTab.path)
          }}
          disabled={!canSave}
          title={
            replayReadOnly
              ? '历史回放为只读，不能保存'
              : activeTab?.error?.conflict
                ? '存在保存冲突，请先重新加载'
                : '保存当前文件（Ctrl+S）'
          }
          aria-label="保存当前文件"
        >
          {saving ? (
            <LoaderCircle size={14} className="mt-spin" aria-hidden="true" />
          ) : (
            <Save size={14} aria-hidden="true" />
          )}
          <span>{saving ? '保存中…' : '保存'}</span>
          <kbd>Ctrl+S</kbd>
        </button>
      </div>

      <div className="ide-body">
        <aside className="ide-sidebar" aria-label="工作树文件">
          <div className="ide-search">
            <Search size={14} aria-hidden="true" />
            <input
              ref={searchInputRef}
              type="search"
              value={searchQuery}
              onChange={(event) => setSearchQuery(event.target.value)}
              onKeyDown={(event: ReactKeyboardEvent<HTMLInputElement>) => {
                if (event.key === 'Escape') {
                  event.preventDefault()
                  setSearchQuery('')
                }
              }}
              placeholder="搜索并打开文件…"
              aria-label="搜索并打开文件"
              autoComplete="off"
              spellCheck={false}
            />
            {searchQuery ? (
              <button
                type="button"
                className="ide-search-clear"
                aria-label="清除搜索"
                title="清除搜索"
                onClick={() => {
                  setSearchQuery('')
                  searchInputRef.current?.focus()
                }}
              >
                <X size={13} aria-hidden="true" />
              </button>
            ) : (
              <kbd className="ide-search-kbd">Ctrl+P</kbd>
            )}
          </div>
          <div className="ide-sidebar-head">
            <span className="ide-sidebar-title">{searchActive ? '搜索结果' : '文件树'}</span>
            <button
              type="button"
              className="icon ide-icon-btn"
              onClick={forceReloadTree}
              disabled={!projectId || Boolean(rootDir?.loading)}
              title="刷新文件树"
              aria-label="刷新文件树"
            >
              <RefreshCw size={13} className={rootDir?.loading ? 'mt-spin' : undefined} aria-hidden="true" />
            </button>
          </div>
          <div className="ide-sidebar-scroll">{renderSidebarContent()}</div>
        </aside>

        <section className="ide-main" aria-label="编辑器">
          {replayReadOnly ? (
            <div className="ide-banner-wrap">
              <Notice tone="info">
                <strong>历史回放 · 只读</strong>
                <span>回放期间可以浏览与搜索文件，但编辑与保存已停用；返回实时后可继续编辑。</span>
              </Notice>
            </div>
          ) : null}
          {fileError ? (
            <div className="ide-banner-wrap">
              <IssueNotice
                info={fileError.info}
                onRetry={
                  projectId && fileError.info.status !== null
                    ? () => {
                        setFileError(null)
                        if (projectId) void openFile(projectId, fileError.path)
                      }
                    : undefined
                }
                onDismiss={() => setFileError(null)}
              />
            </div>
          ) : null}

          <div className="ide-tabs" role="tablist" aria-label="已打开的文件">
            {(projectState?.tabs ?? []).map((tab) => {
              const active = activeTab?.path === tab.path
              const tabDirty = !tab.loading && tab.content !== tab.savedContent
              const TabIcon = isCodeLike(tab.path) ? FileCode : FileText
              return (
                <div
                  key={tab.path}
                  className={`ide-tab${active ? ' is-active' : ''}${tabDirty ? ' is-dirty' : ''}`}
                  role="presentation"
                >
                  <button
                    type="button"
                    role="tab"
                    aria-selected={active}
                    className="ide-tab__main"
                    title={tab.path}
                    onClick={() =>
                      projectId &&
                      updateProject(projectId, (state) => ({ ...state, activePath: tab.path }))
                    }
                  >
                    {tab.loading ? (
                      <LoaderCircle size={13} className="mt-spin" aria-hidden="true" />
                    ) : (
                      <TabIcon size={13} aria-hidden="true" />
                    )}
                    <span className="ide-tab__name ellipsis">{fileNameOf(tab.path)}</span>
                    {tabDirty ? (
                      <span className="ide-dirty-dot" aria-label="未保存" title="有未保存的更改" />
                    ) : null}
                  </button>
                  <button
                    type="button"
                    className="ide-tab__close"
                    aria-label={`关闭 ${tab.path}`}
                    title="关闭标签页"
                    onClick={() => projectId && closeTab(projectId, tab.path)}
                  >
                    <X size={12} aria-hidden="true" />
                  </button>
                </div>
              )
            })}
            {projectState?.tabs.length ? <span className="ide-tabs__fill" /> : null}
          </div>

          {activeTab && !activeTab.loading && activeTab.error ? (
            <div className="ide-banner-wrap">
              <IssueNotice
                info={activeTab.error}
                onReload={
                  activeTab.error.conflict && projectId
                    ? () => void reloadTab(projectId, activeTab.path)
                    : undefined
                }
                onDiscard={
                  dirty && projectId && !activeTab.error.conflict
                    ? () => discardTabChanges(projectId, activeTab.path)
                    : undefined
                }
              />
            </div>
          ) : null}

          <div className="ide-editor-wrap">
            {!activeTab ? (
              <div className="ide-empty" role="status">
                <span className="ide-empty__icon">
                  <FileCode size={22} aria-hidden="true" />
                </span>
                <strong>选择文件开始编辑</strong>
                <span>
                  在左侧文件树中选择文本/代码文件，或按 Ctrl+P 搜索文件名。编辑内容只会在点击“保存”或按 Ctrl+S
                  时写入工作树。
                </span>
              </div>
            ) : activeTab.loading ? (
              <div className="ide-editor-loading" role="status">
                <LoaderCircle size={16} className="mt-spin" aria-hidden="true" />
                <span>正在读取 {activeTab.path}…</span>
              </div>
            ) : runtime && !runtimeError ? (
              <runtime.Editor
                height="100%"
                width="100%"
                path={projectId ? modelPathFor(projectId, activeTab.path) : activeTab.path}
                language={fileLanguage}
                theme={monacoTheme}
                value={activeTab.content}
                onChange={(value) => {
                  if (projectId) changeTabContent(projectId, activeTab.path, value ?? '')
                }}
                onMount={onEditorMount}
                options={editorOptions}
                loading={
                  <div className="ide-editor-loading" role="status">
                    <LoaderCircle size={16} className="mt-spin" aria-hidden="true" />
                    <span>正在加载编辑器…</span>
                  </div>
                }
              />
            ) : runtimeError ? (
              <div className="ide-empty" role="alert">
                <span className="ide-empty__icon is-error">
                  <CircleAlert size={22} aria-hidden="true" />
                </span>
                <strong>编辑器加载失败</strong>
                <span>{runtimeError}</span>
                <button
                  type="button"
                  className="mt-btn"
                  onClick={() => {
                    setRuntimeError(null)
                    setRuntimeAttempt((attempt) => attempt + 1)
                  }}
                >
                  <RefreshCw size={13} aria-hidden="true" />
                  <span>重试加载编辑器</span>
                </button>
              </div>
            ) : (
              <div className="ide-editor-loading" role="status">
                <LoaderCircle size={16} className="mt-spin" aria-hidden="true" />
                <span>正在加载编辑器…</span>
              </div>
            )}
          </div>

          <div className="ide-status" aria-live="polite">
            <span className="ide-status__path ellipsis" title={activeTab?.path}>
              {activeTab ? activeTab.path : workspace ? `${workspace.projectCode} · ${workspace.rootLabel}` : '工作树'}
            </span>
            <span className="ide-status__fill" />
            {activeTab && !activeTab.loading ? (
              <>
                <span className="ide-status__optional">{formatSize(activeTab.size)}</span>
                <span className="ide-status__optional">{countLines(activeTab.content)} 行</span>
                <span className="ide-status__optional">{fileLanguage}</span>
              </>
            ) : null}
            <span className={`ide-status__state${dirty ? ' is-dirty' : ''}${activeTab?.error?.conflict ? ' is-conflict' : ''}`}>
              {statusText}
            </span>
          </div>
        </section>
      </div>
    </div>
  )
}

export default function EditorWorkbench({ conversationId }: { conversationId: string | null }) {
  if (!conversationId) {
    return <NoConversation detail="打开一个会话后即可在代码编辑器中浏览并保存项目工作树的文件。" />
  }
  return <EditorPanel key={conversationId} conversationId={conversationId} />
}
