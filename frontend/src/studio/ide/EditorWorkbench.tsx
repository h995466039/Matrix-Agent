import {
  Fragment,
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
  type ComponentType,
  type KeyboardEvent as ReactKeyboardEvent,
  type ReactNode,
} from 'react'
import {
  AlertTriangle,
  AlignLeft,
  Check,
  ChevronDown,
  ChevronRight,
  CircleAlert,
  Columns2,
  Copy,
  Eye,
  FileCode,
  FilePlus,
  FileText,
  Folder,
  FolderOpen,
  FolderPlus,
  GitBranch,
  Keyboard,
  LoaderCircle,
  PanelLeftClose,
  PanelLeftOpen,
  Pencil,
  RefreshCw,
  RotateCcw,
  Save,
  SaveAll,
  Search,
  Table2,
  Trash2,
  X,
} from 'lucide-react'
import type { DiffEditorProps, EditorProps } from '@monaco-editor/react'
import type * as MonacoApi from 'monaco-editor'
import { ModalDialog } from '../components/ui'
import { studioCodeFont } from '../theme'
import { copyTextToClipboard } from '../conversation/clipboard'
import { useStudio, useStudioStore } from '../store'
import {
  checkoutLabel,
  hasUnsavedChanges,
  rootKindLabel,
  tabFromFile,
  type DirState,
  type EditorBuffer,
  type OpenTab,
} from './editorBuffers'
import {
  NoConversation,
  Notice,
  ProjectSelect,
  ProjectScopeMode,
  useConversationProjection,
  useProjectSelection,
  useToolProjects,
  useToolToast,
} from '../tools/shared'
import {
  createWorkspaceEntry,
  deleteWorkspaceEntry,
  getWorkspaceLspStatus,
  listWorkspaceTree,
  readWorkspaceFile,
  renameWorkspaceEntry,
  requestWorkspaceLsp,
  saveWorkspaceFile,
  searchWorkspaceFiles,
  syncWorkspaceLspDiagnostics,
  workspaceErrorInfo,
  type WorkspaceEntry,
  type WorkspaceErrorInfo,
  type WorkspaceFile,
  type WorkspaceLspDiagnostic,
  type WorkspaceLspLanguage,
  type WorkspaceLspStatus,
  type WorkspaceSearchItem,
} from './workspaceApi'
import {
  isMarkdownPath,
  parseMarkdown,
  type MarkdownBlock,
  type MarkdownInline,
} from './markdownPreview'
import {
  delimitedKindForPath,
  parseDelimited,
  type DelimitedKind,
} from './delimitedPreview'
import './editor.css'

type Monaco = typeof MonacoApi

interface MonacoRuntime {
  Editor: ComponentType<EditorProps>
  DiffEditor: ComponentType<DiffEditorProps>
  monaco: Monaco
}

interface WorkerModule {
  default: new () => Worker
}

interface ReactMonacoModule {
  Editor: ComponentType<EditorProps>
  DiffEditor: ComponentType<DiffEditorProps>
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
      'editorLineNumber.foreground': '#929da9',
      'menu.background': '#20252a',
      'menu.foreground': '#ecf0f4',
      'menu.border': '#454e57',
      'menu.selectionBackground': '#3b4d2a',
      'menu.selectionForeground': '#ffffff',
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
      'editorLineNumber.foreground': '#67717c',
      'menu.background': '#ffffff',
      'menu.foreground': '#19212b',
      'menu.border': '#c4cbd3',
      'menu.selectionBackground': '#d7e8c8',
      'menu.selectionForeground': '#19212b',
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

let languagesConfigured = false

/**
 * Enable Monaco's built-in language services (diagnostics, completion, hover,
 * definitions, formatting) for the languages supported by the local workers.
 * No language server or network request is involved.
 */
function configureMonacoLanguages(monaco: Monaco): void {
  if (languagesConfigured) return
  languagesConfigured = true
  const ts = monaco.typescript
  if (ts) {
    ts.typescriptDefaults.setCompilerOptions({
      allowNonTsExtensions: true,
      target: ts.ScriptTarget.ES2020,
      module: ts.ModuleKind.ESNext,
      moduleResolution: ts.ModuleResolutionKind.NodeJs,
      jsx: ts.JsxEmit.React,
      noEmit: true,
      strict: true,
      skipLibCheck: true,
    })
    ts.typescriptDefaults.setDiagnosticsOptions({
      noSemanticValidation: false,
      noSyntaxValidation: false,
      onlyVisible: false,
    })
    ts.typescriptDefaults.setEagerModelSync(true)
    ts.javascriptDefaults.setCompilerOptions({
      allowNonTsExtensions: true,
      allowJs: true,
      checkJs: true,
      target: ts.ScriptTarget.ES2020,
      module: ts.ModuleKind.ESNext,
      moduleResolution: ts.ModuleResolutionKind.NodeJs,
      jsx: ts.JsxEmit.React,
      noEmit: true,
      strict: false,
      skipLibCheck: true,
    })
    ts.javascriptDefaults.setDiagnosticsOptions({
      noSemanticValidation: false,
      noSyntaxValidation: false,
      onlyVisible: false,
    })
    ts.javascriptDefaults.setEagerModelSync(true)
  }
  const json = monaco.json
  if (json) {
    json.jsonDefaults.setDiagnosticsOptions({
      validate: true,
      allowComments: false,
      enableSchemaRequest: false,
      schemas: [],
    })
  }
  const css = monaco.css
  if (css) {
    css.cssDefaults.setOptions({ validate: true })
    css.scssDefaults.setOptions({ validate: true })
    css.lessDefaults.setOptions({ validate: true })
  }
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
    configureMonacoLanguages(monaco)
    return { Editor: reactModule.Editor, DiffEditor: reactModule.DiffEditor, monaco }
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

function modelPathFor(buffer: EditorBuffer, filePath: string): string {
  const encodedPath = filePath.split('/').map(encodeURIComponent).join('/')
  return `matrix://workspace/${encodeURIComponent(buffer.conversationId)}/${buffer.workspace.locationId}/${encodedPath}`
}

interface FilePrompt {
  path: string
  action: 'close' | 'reload'
  disk?: WorkspaceFile
  error?: string
  busy?: boolean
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

type EntryFormMode = 'create-file' | 'create-folder' | 'rename'

interface EntryFormState {
  mode: EntryFormMode
  value: string
  targetPath?: string
  targetKind?: 'file' | 'directory'
}

interface DeleteTarget {
  path: string
  kind: 'file' | 'directory'
  recursive: boolean
}

interface MarkerSummary {
  errors: number
  warnings: number
  infos: number
}

const EMPTY_MARKERS: MarkerSummary = { errors: 0, warnings: 0, infos: 0 }

const LSP_MARKER_OWNER = 'matrix-studio-lsp'
const EXTERNAL_LSP_LANGUAGES: readonly WorkspaceLspLanguage[] = [
  'python',
  'java',
  'go',
  'rust',
  'typescript',
  'javascript',
]
const LSP_LANGUAGE_LABELS: Record<WorkspaceLspLanguage, string> = {
  python: 'Python',
  java: 'Java',
  go: 'Go',
  rust: 'Rust',
  typescript: 'TypeScript',
  javascript: 'JavaScript',
}
const LSP_INSTALL_HINTS: Record<WorkspaceLspLanguage, string> = {
  python:
    '安装 pyright（npm i -g pyright）或 python-lsp-server（pip install python-lsp-server），或设置 MATRIX_STUDIO_LSP_PYTHON_COMMAND',
  java:
    '安装 JDK 与 Eclipse JDT LS（jdtls）并加入 PATH，或设置 MATRIX_STUDIO_LSP_JAVA_COMMAND（可带 -data 参数）',
  go: '安装 gopls，或设置 MATRIX_STUDIO_LSP_GO_COMMAND',
  rust: '安装 rust-analyzer，或设置 MATRIX_STUDIO_LSP_RUST_COMMAND',
  typescript:
    '安装 typescript-language-server（npm i -g typescript-language-server typescript），或设置 MATRIX_STUDIO_LSP_TS_COMMAND',
  javascript:
    '安装 typescript-language-server（npm i -g typescript-language-server typescript），或设置 MATRIX_STUDIO_LSP_TS_COMMAND',
}
const BUILTIN_LANGUAGE_LABELS: Record<string, string> = {
  typescript: 'TypeScript',
  javascript: 'JavaScript',
  json: 'JSON',
  css: 'CSS',
  scss: 'SCSS',
  less: 'LESS',
  html: 'HTML',
}

interface LspProviderContext {
  conversationId: string
  locationId: string
  projectId: string | null
  activePath: string | null
  content: string
  language: WorkspaceLspLanguage | null
  available: boolean
  modelUri: string | null
}

interface LspPillState {
  tone: 'is-available' | 'is-pending' | 'is-unavailable' | 'is-warn' | 'is-builtin'
  label: string
  title: string
}

interface LspDiagState {
  key: string
  phase: 'syncing' | 'ready' | 'timeout' | 'error'
  detail: string | null
}

function lspLanguageForIdePath(filePath: string): WorkspaceLspLanguage | null {
  const language = languageForPath(filePath)
  if (
    language === 'python' ||
    language === 'java' ||
    language === 'go' ||
    language === 'rust' ||
    language === 'typescript' ||
    language === 'javascript'
  ) {
    return language
  }
  return null
}

function monacoCompletionKind(
  monaco: Monaco,
  kind: string | null,
): MonacoApi.languages.CompletionItemKind {
  const kinds = monaco.languages.CompletionItemKind
  switch (kind) {
    case 'method':
      return kinds.Method
    case 'function':
      return kinds.Function
    case 'constructor':
      return kinds.Constructor
    case 'field':
      return kinds.Field
    case 'variable':
      return kinds.Variable
    case 'class':
      return kinds.Class
    case 'struct':
      return kinds.Struct
    case 'interface':
      return kinds.Interface
    case 'module':
      return kinds.Module
    case 'property':
      return kinds.Property
    case 'event':
      return kinds.Event
    case 'operator':
      return kinds.Operator
    case 'unit':
      return kinds.Unit
    case 'value':
      return kinds.Value
    case 'constant':
      return kinds.Constant
    case 'enum':
      return kinds.Enum
    case 'enumMember':
      return kinds.EnumMember
    case 'keyword':
      return kinds.Keyword
    case 'snippet':
      return kinds.Snippet
    case 'color':
      return kinds.Color
    case 'file':
      return kinds.File
    case 'reference':
      return kinds.Reference
    case 'folder':
      return kinds.Folder
    case 'typeParameter':
      return kinds.TypeParameter
    default:
      return kinds.Text
  }
}

function monacoSeverityFor(
  monaco: Monaco,
  severity: WorkspaceLspDiagnostic['severity'],
): MonacoApi.MarkerSeverity {
  if (severity === 'error') return monaco.MarkerSeverity.Error
  if (severity === 'warning') return monaco.MarkerSeverity.Warning
  if (severity === 'info') return monaco.MarkerSeverity.Info
  return monaco.MarkerSeverity.Hint
}

const FORMATTABLE_LANGUAGES = new Set([
  'typescript',
  'javascript',
  'json',
  'css',
  'scss',
  'less',
  'html',
])

const EDITOR_SHORTCUTS: Array<{ keys: string; label: string }> = [
  { keys: 'Ctrl/⌘ + S', label: '保存当前文件' },
  { keys: 'Ctrl/⌘ + Shift + S', label: '保存全部未保存文件' },
  { keys: 'Ctrl/⌘ + P', label: '搜索并打开文件' },
  { keys: 'Ctrl/⌘ + F', label: '查找' },
  { keys: 'Ctrl/⌘ + H', label: '查找并替换' },
  { keys: 'Shift + Alt + F', label: '格式化文档（内置语言服务）' },
  { keys: 'Ctrl + Space', label: '触发补全建议' },
  { keys: 'F12', label: '转到定义' },
  { keys: 'F2', label: '重命名符号（内置语言服务）' },
  { keys: 'Esc', label: '关闭查找框、浮层或对话框' },
]

function directoryChainForEntry(entryPath: string, includeSelf: boolean): string[] {
  const parts = entryPath.split('/')
  const directories = ['']
  const count = includeSelf ? parts.length : parts.length - 1
  for (let index = 1; index <= count; index += 1) {
    directories.push(parts.slice(0, index).join('/'))
  }
  return directories
}

function parentDirectoryOf(entryPath: string): string {
  const index = entryPath.lastIndexOf('/')
  return index >= 0 ? entryPath.slice(0, index) : ''
}

function isUnderPath(candidate: string, basePath: string): boolean {
  return candidate === basePath || candidate.startsWith(`${basePath}/`)
}

function sameMarkerSummary(left: MarkerSummary, right: MarkerSummary): boolean {
  return left.errors === right.errors && left.warnings === right.warnings && left.infos === right.infos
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
            <span>{info.conflict ? '比较磁盘版本' : '重新加载'}</span>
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
  readOnly: boolean
  onToggleDir: (dirPath: string) => void
  onOpenFile: (entry: WorkspaceEntry) => void
  onRetryDir: (dirPath: string) => void
  onRename: (entry: { path: string; kind: 'file' | 'directory' }) => void
  onDelete: (entry: { path: string; kind: 'file' | 'directory' }) => void
}

function IdeTree({
  depth,
  entries,
  dirs,
  expanded,
  activePath,
  openPaths,
  dirtyPaths,
  readOnly,
  onToggleDir,
  onOpenFile,
  onRetryDir,
  onRename,
  onDelete,
}: TreeProps) {
  return (
    <ul className="ide-tree" role={depth === 0 ? 'tree' : 'group'} aria-label={depth === 0 ? '工作树文件' : undefined}>
      {entries.map((entry) => {
        const padding = { paddingLeft: `${8 + depth * 13}px` }
        if (entry.kind === 'directory') {
          const open = expanded[entry.path] === true
          const dirState = dirs[entry.path]
          return (
            <li key={entry.path} role="none" className="ide-tree-item">
              <div className="ide-tree-row-wrap">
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
                {!readOnly ? (
                  <span className="ide-tree-actions">
                    <button
                      type="button"
                      className="ide-tree-action"
                      aria-label={`重命名 ${entry.path}`}
                      title="重命名"
                      onClick={() => onRename({ path: entry.path, kind: 'directory' })}
                    >
                      <Pencil size={12} aria-hidden="true" />
                    </button>
                    <button
                      type="button"
                      className="ide-tree-action is-danger"
                      aria-label={`删除 ${entry.path}`}
                      title="删除"
                      onClick={() => onDelete({ path: entry.path, kind: 'directory' })}
                    >
                      <Trash2 size={12} aria-hidden="true" />
                    </button>
                  </span>
                ) : null}
              </div>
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
                          readOnly={readOnly}
                          onToggleDir={onToggleDir}
                          onOpenFile={onOpenFile}
                          onRetryDir={onRetryDir}
                          onRename={onRename}
                          onDelete={onDelete}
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
          <li key={entry.path} role="none" className="ide-tree-item">
            <div className="ide-tree-row-wrap">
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
              {!readOnly ? (
                <span className="ide-tree-actions">
                  <button
                    type="button"
                    className="ide-tree-action"
                    aria-label={`重命名 ${entry.path}`}
                    title="重命名"
                    onClick={() => onRename({ path: entry.path, kind: 'file' })}
                  >
                    <Pencil size={12} aria-hidden="true" />
                  </button>
                  <button
                    type="button"
                    className="ide-tree-action is-danger"
                    aria-label={`删除 ${entry.path}`}
                    title="删除"
                    onClick={() => onDelete({ path: entry.path, kind: 'file' })}
                  >
                    <Trash2 size={12} aria-hidden="true" />
                  </button>
                </span>
              ) : null}
            </div>
          </li>
        )
      })}
    </ul>
  )
}

type IdeViewMode = 'edit' | 'split' | 'preview' | 'table'
type PreviewSurface = 'markdown' | 'delimited' | null

function previewSurfaceForPath(filePath: string): PreviewSurface {
  if (isMarkdownPath(filePath)) return 'markdown'
  if (delimitedKindForPath(filePath)) return 'delimited'
  return null
}

function resolveViewMode(surface: PreviewSurface, stored: IdeViewMode | undefined): IdeViewMode {
  if (surface === 'markdown') return stored === 'split' || stored === 'preview' ? stored : 'edit'
  if (surface === 'delimited') return stored === 'table' ? 'table' : 'edit'
  return 'edit'
}

function CopyableCodeBlock({ language, code }: { language: string; code: string }) {
  const [copied, setCopied] = useState<'idle' | 'copied' | 'failed'>('idle')
  const timerRef = useRef<number | null>(null)
  useEffect(
    () => () => {
      if (timerRef.current !== null) window.clearTimeout(timerRef.current)
    },
    [],
  )
  const copy = useCallback(() => {
    const mark = (state: 'copied' | 'failed') => {
      setCopied(state)
      if (timerRef.current !== null) window.clearTimeout(timerRef.current)
      timerRef.current = window.setTimeout(() => setCopied('idle'), 1600)
    }
    const fallback = () => {
      try {
        const textarea = document.createElement('textarea')
        textarea.value = code
        textarea.setAttribute('readonly', '')
        textarea.style.position = 'fixed'
        textarea.style.opacity = '0'
        document.body.appendChild(textarea)
        textarea.select()
        const success = document.execCommand('copy')
        document.body.removeChild(textarea)
        mark(success ? 'copied' : 'failed')
      } catch {
        mark('failed')
      }
    }
    if (typeof navigator !== 'undefined' && navigator.clipboard?.writeText) {
      void navigator.clipboard
        .writeText(code)
        .then(() => mark('copied'))
        .catch(fallback)
    } else {
      fallback()
    }
  }, [code])
  const label = copied === 'copied' ? '已复制' : copied === 'failed' ? '复制失败' : '复制'
  return (
    <div className="ide-md-code">
      <div className="ide-md-code__head">
        <span className="ide-md-code__lang">{language || 'text'}</span>
        <button
          type="button"
          className={`ide-md-copy${copied === 'copied' ? ' is-copied' : ''}`}
          onClick={copy}
          aria-label={copied === 'copied' ? '代码已复制' : '复制代码'}
          title="复制代码"
        >
          {copied === 'copied' ? (
            <Check size={12} aria-hidden="true" />
          ) : (
            <Copy size={12} aria-hidden="true" />
          )}
          <span>{label}</span>
        </button>
      </div>
      <pre>
        <code className={language ? `language-${language}` : undefined}>{code}</code>
      </pre>
    </div>
  )
}

function renderMarkdownInlines(inlines: MarkdownInline[], keyPrefix: string): ReactNode[] {
  return inlines.map((inline, index) => {
    const key = `${keyPrefix}-${index}`
    switch (inline.kind) {
      case 'text':
        return <Fragment key={key}>{inline.text}</Fragment>
      case 'strong':
        return <strong key={key}>{renderMarkdownInlines(inline.children, key)}</strong>
      case 'emphasis':
        return <em key={key}>{renderMarkdownInlines(inline.children, key)}</em>
      case 'strike':
        return <del key={key}>{renderMarkdownInlines(inline.children, key)}</del>
      case 'code':
        return (
          <code key={key} className="ide-md-inline-code">
            {inline.text}
          </code>
        )
      case 'link':
        return (
          <a key={key} href={inline.href} target="_blank" rel="noopener noreferrer" title={inline.href}>
            {renderMarkdownInlines(inline.children, key)}
          </a>
        )
      case 'break':
        return <br key={key} />
    }
  })
}

function renderMarkdownHeading(
  block: Extract<MarkdownBlock, { kind: 'heading' }>,
  key: string,
): ReactNode {
  const children = renderMarkdownInlines(block.inlines, key)
  switch (block.level) {
    case 1:
      return <h1 key={key}>{children}</h1>
    case 2:
      return <h2 key={key}>{children}</h2>
    case 3:
      return <h3 key={key}>{children}</h3>
    case 4:
      return <h4 key={key}>{children}</h4>
    case 5:
      return <h5 key={key}>{children}</h5>
    case 6:
      return <h6 key={key}>{children}</h6>
  }
}

function renderMarkdownList(
  block: Extract<MarkdownBlock, { kind: 'list' }>,
  keyPrefix: string,
): ReactNode {
  const items = block.items.map((item, index) => {
    const itemKey = `${keyPrefix}-${index}`
    if (item.checked !== null) {
      return (
        <li key={itemKey} className="is-task">
          <input
            type="checkbox"
            className="ide-md-task-check"
            checked={item.checked}
            disabled
            readOnly
            tabIndex={-1}
            aria-label={item.checked ? '已完成' : '未完成'}
          />
          <div className="ide-md-task-body">
            {item.blocks.length > 0 ? renderMarkdownBlocks(item.blocks, itemKey) : null}
          </div>
        </li>
      )
    }
    return (
      <li key={itemKey}>
        {item.blocks.length > 0 ? (
          renderMarkdownBlocks(item.blocks, itemKey)
        ) : (
          <span className="ide-md-empty-item" aria-hidden="true">
            {'\u00a0'}
          </span>
        )}
      </li>
    )
  })
  return block.ordered ? (
    <ol key={keyPrefix} start={block.start !== 1 ? block.start : undefined}>
      {items}
    </ol>
  ) : (
    <ul key={keyPrefix}>{items}</ul>
  )
}

function renderMarkdownBlocks(blocks: MarkdownBlock[], keyPrefix: string): ReactNode[] {
  return blocks.map((block, index) => {
    const key = `${keyPrefix}-${index}`
    switch (block.kind) {
      case 'heading':
        return renderMarkdownHeading(block, key)
      case 'paragraph':
        return <p key={key}>{renderMarkdownInlines(block.inlines, key)}</p>
      case 'code':
        return <CopyableCodeBlock key={key} language={block.language} code={block.code} />
      case 'blockquote':
        return <blockquote key={key}>{renderMarkdownBlocks(block.blocks, key)}</blockquote>
      case 'hr':
        return <hr key={key} />
      case 'list':
        return renderMarkdownList(block, key)
      case 'table':
        return (
          <div className="ide-md-table-wrap" key={key}>
            <table>
              <thead>
                <tr>
                  {block.header.map((cell, column) => (
                    <th
                      key={column}
                      scope="col"
                      style={block.align[column] ? { textAlign: block.align[column] } : undefined}
                    >
                      {renderMarkdownInlines(cell, `${key}-h${column}`)}
                    </th>
                  ))}
                </tr>
              </thead>
              {block.rows.length > 0 ? (
                <tbody>
                  {block.rows.map((row, rowIndex) => (
                    <tr key={rowIndex}>
                      {row.map((cell, column) => (
                        <td
                          key={column}
                          style={block.align[column] ? { textAlign: block.align[column] } : undefined}
                        >
                          {renderMarkdownInlines(cell, `${key}-r${rowIndex}c${column}`)}
                        </td>
                      ))}
                    </tr>
                  ))}
                </tbody>
              ) : null}
            </table>
          </div>
        )
    }
  })
}

function PreviewStatusBanner({
  conflict,
  dirty,
  label,
}: {
  conflict: boolean
  dirty: boolean
  label: string
}) {
  if (conflict) {
    return (
      <div className="ide-preview-banner is-conflict" role="alert">
        <AlertTriangle size={14} aria-hidden="true" />
        <div className="ide-preview-banner__body">
          <strong>外部修改冲突 · 当前显示未保存草稿</strong>
          <span>
            文件已在别处被修改；{label}来自你的本地草稿，重新加载前不会覆盖磁盘版本。
          </span>
        </div>
      </div>
    )
  }
  if (!dirty) return null
  return (
    <div className="ide-preview-banner is-draft" role="note">
      <Pencil size={12} aria-hidden="true" />
      <span>草稿预览 · 尚未保存</span>
    </div>
  )
}

function MarkdownPreview({
  content,
  conflict,
  dirty,
}: {
  content: string
  conflict: boolean
  dirty: boolean
}) {
  const blocks = useMemo(() => parseMarkdown(content), [content])
  return (
    <div className="ide-preview-pane">
      <PreviewStatusBanner conflict={conflict} dirty={dirty} label="Markdown 预览" />
      <div className="ide-preview-scroll">
        {blocks.length === 0 ? (
          <div className="ide-preview-empty">没有可预览的 Markdown 内容</div>
        ) : (
          <article className="ide-md" aria-label="Markdown 预览">
            {renderMarkdownBlocks(blocks, 'md')}
          </article>
        )}
      </div>
    </div>
  )
}

function DelimitedPreview({
  content,
  kind,
  conflict,
  dirty,
}: {
  content: string
  kind: DelimitedKind
  conflict: boolean
  dirty: boolean
}) {
  const table = useMemo(() => parseDelimited(content, kind), [content, kind])
  const columns = Array.from({ length: table.columns }, (_, index) => index)
  const headerRow = table.rows[0] ?? []
  const bodyRows = table.rows.slice(1)
  const notes: string[] = []
  if (table.truncated) {
    notes.push(
      `内容超出预览上限，已截断：仅显示前 ${table.rows.length} 行 × ${table.columns} 列（原始 ${table.totalRows} 行 × ${table.totalColumns} 列，上限 ${table.maxRows} 行 × ${table.maxColumns} 列）。`,
    )
  }
  if (table.unterminatedQuote) notes.push('检测到未闭合的引号，已按文件末尾解析。')
  return (
    <div className="ide-preview-pane">
      <PreviewStatusBanner conflict={conflict} dirty={dirty} label="表格预览" />
      <div className="ide-preview-scroll">
        {notes.length > 0 ? (
          <div className="ide-table-note" role="note">
            <AlertTriangle size={13} aria-hidden="true" />
            <span>{notes.join(' ')}</span>
          </div>
        ) : null}
        {table.rows.length === 0 ? (
          <div className="ide-preview-empty">没有可显示的表格内容</div>
        ) : (
          <div className="ide-table-wrap">
            <table
              className="ide-table"
              aria-label={kind === 'tsv' ? 'TSV 表格预览' : 'CSV 表格预览'}
            >
              <thead>
                <tr>
                  {columns.map((column) => (
                    <th key={column} scope="col">
                      {headerRow[column] ?? ''}
                    </th>
                  ))}
                </tr>
              </thead>
              {bodyRows.length > 0 ? (
                <tbody>
                  {bodyRows.map((row, rowIndex) => (
                    <tr key={rowIndex}>
                      {columns.map((column) => (
                        <td key={column}>{row[column] ?? ''}</td>
                      ))}
                    </tr>
                  ))}
                </tbody>
              ) : null}
            </table>
          </div>
        )}
      </div>
    </div>
  )
}

function EditorPanel({ buffer, projectPicker, visible }: {
  buffer: EditorBuffer
  projectPicker: ReactNode
  visible: boolean
}) {
  const { conversationId } = buffer
  const { projectId, locationId } = buffer.workspace
  const projection = useConversationProjection(conversationId)
  const toast = useToolToast()
  const theme = useStudio((state) => state.theme)
  const reducedMotion = useReducedMotion()
  const replayReadOnly = projection?.replay?.mode === 'replay'
  const projectState = useSyncExternalStore(buffer.subscribe, buffer.getState)
  const updateProject = buffer.update
  const [fileError, setFileError] = useState<OpenFailure | null>(null)
  const [searchQuery, setSearchQuery] = useState('')
  const [search, setSearch] = useState<SearchState>({ loading: false, error: null, items: [], truncated: false })
  const [runtime, setRuntime] = useState<MonacoRuntime | null>(null)
  const [runtimeError, setRuntimeError] = useState<string | null>(null)
  const [runtimeAttempt, setRuntimeAttempt] = useState(0)
  const [markers, setMarkers] = useState<MarkerSummary>(EMPTY_MARKERS)
  const [refreshing, setRefreshing] = useState(false)
  const [selectedDirPrefix, setSelectedDirPrefix] = useState('')
  const [entryForm, setEntryForm] = useState<EntryFormState | null>(null)
  const [entryFormError, setEntryFormError] = useState<string | null>(null)
  const [entryFormBusy, setEntryFormBusy] = useState(false)
  const [deleteTarget, setDeleteTarget] = useState<DeleteTarget | null>(null)
  const [deleteError, setDeleteError] = useState<string | null>(null)
  const [deleteBusy, setDeleteBusy] = useState(false)
  const [filePrompt, setFilePrompt] = useState<FilePrompt | null>(null)
  const [treeVisible, setTreeVisible] = useState(true)
  const [helpOpen, setHelpOpen] = useState(false)
  const [viewModes, setViewModes] = useState<Record<string, IdeViewMode>>({})
  const [lspStatus, setLspStatus] = useState<WorkspaceLspStatus | null>(null)
  const [lspStatusError, setLspStatusError] = useState<string | null>(null)
  const [lspStatusLoading, setLspStatusLoading] = useState(false)
  const [lspRefreshNonce, setLspRefreshNonce] = useState(0)
  const [lspRuntimeError, setLspRuntimeError] = useState<string | null>(null)
  const [lspDiagState, setLspDiagState] = useState<LspDiagState | null>(null)

  const loadedDirRef = useRef(new Set<string>())
  const inflightDirRef = useRef(new Set<string>())
  const openingRef = useRef(new Set<string>())
  const savingRef = useRef(new Set<string>())
  const reloadingRef = useRef(new Set<string>())
  const searchSeqRef = useRef(0)
  const searchInputRef = useRef<HTMLInputElement | null>(null)
  const panelRef = useRef<HTMLDivElement | null>(null)
  const saveRef = useRef<() => void>(() => {})
  const saveAllRef = useRef<() => void>(() => {})
  const formatRef = useRef<() => void>(() => {})
  const editorRef = useRef<MonacoApi.editor.IStandaloneCodeEditor | null>(null)
  const monacoRef = useRef<Monaco | null>(null)
  const lspStatusSeqRef = useRef(0)
  const lspDiagSeqRef = useRef(0)
  const lspContextRef = useRef<LspProviderContext | null>(null)
  const openLspTargetRef = useRef<(pid: string, path: string) => void>(() => {})

  const refreshMarkers = useCallback(() => {
    const editor = editorRef.current
    const monaco = monacoRef.current
    const model = editor?.getModel()
    if (!editor || !monaco || !model) {
      setMarkers((previous) => (sameMarkerSummary(previous, EMPTY_MARKERS) ? previous : EMPTY_MARKERS))
      return
    }
    const current = monaco.editor.getModelMarkers({ resource: model.uri })
    let errors = 0
    let warnings = 0
    let infos = 0
    for (const marker of current) {
      if (marker.severity === monaco.MarkerSeverity.Error) errors += 1
      else if (marker.severity === monaco.MarkerSeverity.Warning) warnings += 1
      else if (marker.severity === monaco.MarkerSeverity.Info) infos += 1
    }
    const next = { errors, warnings, infos }
    setMarkers((previous) => (sameMarkerSummary(previous, next) ? previous : next))
  }, [])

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
        const listing = await listWorkspaceTree(conversationId, pid, dirPath, locationId)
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
    [conversationId, locationId, updateProject],
  )

  const activePathForMarkers = projectState.activePath

  useEffect(() => {
    const models = new Set(projectState.tabs.map((tab) => tab.path))
    buffer.releaseModels(models)
  }, [buffer, projectState.tabs])

  useEffect(() => () => {
    const dirty = buffer.getState().tabs.filter(hasUnsavedChanges)
    buffer.releaseModels(new Set(dirty.map((tab) => tab.path)))
  }, [buffer])

  // Recompute the active model's Monaco markers when the visible file changes.
  useEffect(() => {
    if (!runtime) return
    const timer = window.setTimeout(refreshMarkers, 40)
    return () => window.clearTimeout(timer)
  }, [activePathForMarkers, runtime, refreshMarkers])

  // Recompute markers whenever Monaco publishes new diagnostics.
  useEffect(() => {
    if (!runtime) return
    const disposable = runtime.monaco.editor.onDidChangeMarkers(() => refreshMarkers())
    refreshMarkers()
    return () => disposable.dispose()
  }, [runtime, refreshMarkers])


  // Escape closes the top-most IDE dialog.
  useEffect(() => {
    const onEscape = (event: KeyboardEvent) => {
      if (event.key !== 'Escape' || event.isComposing || !panelRef.current?.getClientRects().length) return
      if (deleteTarget && !deleteBusy) {
        event.preventDefault()
        setDeleteTarget(null)
      } else if (helpOpen) {
        event.preventDefault()
        setHelpOpen(false)
      }
    }
    window.addEventListener('keydown', onEscape)
    return () => window.removeEventListener('keydown', onEscape)
  }, [deleteTarget, deleteBusy, helpOpen])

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
      void searchWorkspaceFiles(conversationId, projectId, trimmed, 40, locationId)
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
      const existing = buffer.getState().tabs.some((tab) => tab.path === requestedPath)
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
        const file = await readWorkspaceFile(conversationId, pid, requestedPath, locationId)
        updateProject(pid, (state) => ({
          ...state,
          workspace: file.workspace,
          tabs: state.tabs.map((tab) => tab.path === requestedPath ? tabFromFile(file) : tab),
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
      setSelectedDirPrefix(dirPath ? `${dirPath}/` : '')
      const currentlyOpen = buffer.getState().expanded[dirPath] === true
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

  const collectLoadedDirectories = useCallback((includeExpanded = true): string[] => {
    const state = buffer.getState()
    const targets = new Set<string>([''])
    for (const [dirPath, dirState] of Object.entries(state.dirs)) {
      if (dirState.loaded || dirPath === '') targets.add(dirPath)
    }
    if (includeExpanded) {
      for (const [dirPath, open] of Object.entries(state.expanded)) {
        if (open) targets.add(dirPath)
      }
    }
    return Array.from(targets)
  }, [buffer])

  const refreshDirectories = useCallback(
    async (pid: string, paths?: string[]) => {
      const targets =
        paths && paths.length > 0
          ? Array.from(new Set<string>(['', ...paths]))
          : collectLoadedDirectories()
      await Promise.all(targets.map((dirPath) => loadDirectory(pid, dirPath, true)))
    },
    [collectLoadedDirectories, loadDirectory],
  )

  const refreshTree = useCallback(
    (pid: string) => {
      setRefreshing(true)
      void refreshDirectories(pid).finally(() => setRefreshing(false))
    },
    [refreshDirectories],
  )

  const closeTab = useCallback(
    (pid: string, filePath: string, confirmed = false) => {
      const tab = buffer.getState().tabs.find((entry) => entry.path === filePath)
      if (!tab || tab.loading || (tab.saving && !confirmed)) return
      if (!confirmed && (tab.content !== tab.savedContent || tab.error?.conflict)) {
        setFilePrompt({ path: filePath, action: 'close' })
        return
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
      const tab = buffer.getState().tabs.find((entry) => entry.path === filePath)
      if (!tab || tab.loading || tab.saving) return
      const reloadKey = `${pid}\u0000${filePath}`
      if (reloadingRef.current.has(reloadKey)) return
      if (tab.content !== tab.savedContent || tab.error?.conflict) {
        setFilePrompt({ path: filePath, action: 'reload' })
        return
      }
      reloadingRef.current.add(reloadKey)
      patchTab(pid, filePath, { loading: true, error: null })
      try {
        const file = await readWorkspaceFile(conversationId, pid, filePath, locationId)
        updateProject(pid, (state) => ({
          ...state,
          workspace: file.workspace,
          tabs: state.tabs.map((entry) => entry.path === filePath ? tabFromFile(file) : entry),
        }))
      } catch (error) {
        patchTab(pid, filePath, { loading: false, error: workspaceErrorInfo(error) })
      } finally {
        reloadingRef.current.delete(reloadKey)
      }
    },
    [buffer, conversationId, locationId, patchTab, updateProject],
  )

  const saveTab = useCallback(
    async (pid: string, filePath: string) => {
      if (replayReadOnly) return false
      const tab = buffer.getState().tabs.find((entry) => entry.path === filePath)
      if (!tab || tab.loading || tab.saving || tab.error?.conflict) return false
      if (tab.content === tab.savedContent) return true
      const lockKey = `${pid}\u0000${filePath}`
      if (savingRef.current.has(lockKey)) return false
      savingRef.current.add(lockKey)
      const snapshot = tab.content
      patchTab(pid, filePath, { saving: true, error: null })
      try {
        const result = await saveWorkspaceFile(conversationId, pid, filePath, snapshot, tab.sha256, locationId)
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
        const current = buffer.getState().tabs.find((entry) => entry.path === filePath)
        if (current?.content !== snapshot) {
          toast.info('已保存上一次修改', `${filePath} 仍有新的更改待保存。`)
          return false
        }
        toast.success('文件已保存', `${checkoutLabel(result.workspace)} · ${filePath} · ${formatSize(result.bytes)}`)
        return true
      } catch (error) {
        const info = workspaceErrorInfo(error)
        patchTab(pid, filePath, { saving: false, error: info })
        toast.error(info.conflict ? '保存冲突，草稿已保留' : '保存失败', info.message)
        return false
      } finally {
        savingRef.current.delete(lockKey)
      }
    },
    [conversationId, patchTab, replayReadOnly, toast, updateProject],
  )

  const saveAllTabs = useCallback(
    async (pid: string) => {
      if (replayReadOnly) return
      const state = buffer.getState()
      const targets = (state?.tabs ?? []).filter(
        (tab) => !tab.loading && !tab.saving && tab.content !== tab.savedContent,
      )
      if (targets.length === 0) return
      let skippedConflict = false
      for (const tab of targets) {
        if (tab.error?.conflict) {
          skippedConflict = true
          continue
        }
        await saveTab(pid, tab.path)
      }
      if (skippedConflict) {
        toast.info('部分文件未保存', '存在保存冲突的文件需要先重新加载后再保存。')
      }
    },
    [replayReadOnly, saveTab, toast],
  )

  const refreshAfterCreate = useCallback(
    async (pid: string, entryPath: string, kind: 'file' | 'directory') => {
      const chain = directoryChainForEntry(entryPath, kind === 'directory')
      updateProject(pid, (state) => {
        const expanded = { ...state.expanded }
        for (const dirPath of chain) {
          if (dirPath) expanded[dirPath] = true
        }
        return { ...state, expanded }
      })
      await Promise.all(chain.map((dirPath) => loadDirectory(pid, dirPath, true)))
    },
    [loadDirectory, updateProject],
  )

  const applyRenamedEntry = useCallback(
    async (pid: string, oldPath: string, newPath: string, kind: 'file' | 'directory') => {
      const mapPath = (value: string) =>
        value === oldPath
          ? newPath
          : isUnderPath(value, oldPath)
            ? `${newPath}${value.slice(oldPath.length)}`
            : value
      const ancestorDirs = directoryChainForEntry(newPath, kind === 'directory')
      const targets = new Set<string>(collectLoadedDirectories().map(mapPath))
      for (const dirPath of ancestorDirs) targets.add(dirPath)
      targets.add('')
      updateProject(pid, (state) => {
        const tabs = state.tabs.map((tab) => {
          const nextPath = mapPath(tab.path)
          return nextPath === tab.path ? tab : { ...tab, path: nextPath }
        })
        const expanded: Record<string, boolean> = {}
        for (const [key, value] of Object.entries(state.expanded)) expanded[mapPath(key)] = value
        for (const dirPath of ancestorDirs) {
          if (dirPath) expanded[dirPath] = true
        }
        const dirs: Record<string, DirState> = {}
        for (const [key, value] of Object.entries(state.dirs)) dirs[mapPath(key)] = value
        return {
          ...state,
          tabs,
          activePath: state.activePath ? mapPath(state.activePath) : null,
          expanded,
          dirs,
        }
      })
      const oldPrefixKey = `${pid}\u0000${oldPath}`
      for (const key of Array.from(loadedDirRef.current)) {
        if (key === oldPrefixKey || key.startsWith(`${oldPrefixKey}/`)) loadedDirRef.current.delete(key)
      }
      await Promise.all(Array.from(targets).map((dirPath) => loadDirectory(pid, dirPath, true)))
    },
    [collectLoadedDirectories, loadDirectory, updateProject],
  )

  const applyDeletedEntry = useCallback(
    async (pid: string, deletedPath: string, kind: 'file' | 'directory') => {
      const inDeletedSubtree = (candidate: string) =>
        kind === 'directory' && isUnderPath(candidate, deletedPath)
      const matchesDeleted = (candidate: string) =>
        kind === 'directory' ? isUnderPath(candidate, deletedPath) : candidate === deletedPath
      const targets = new Set<string>(
        collectLoadedDirectories().filter((dirPath) => !inDeletedSubtree(dirPath)),
      )
      targets.add('')
      targets.add(parentDirectoryOf(deletedPath))
      const exactLoadedKey = `${pid}\u0000${deletedPath}`
      for (const key of Array.from(loadedDirRef.current)) {
        if (key === exactLoadedKey || (kind === 'directory' && key.startsWith(`${exactLoadedKey}/`))) {
          loadedDirRef.current.delete(key)
        }
      }
      updateProject(pid, (state) => {
        const oldIndex = state.activePath
          ? state.tabs.findIndex((tab) => tab.path === state.activePath)
          : -1
        const tabs = state.tabs.filter((tab) => !matchesDeleted(tab.path))
        let activePath = state.activePath
        if (activePath && matchesDeleted(activePath)) {
          const fallback = tabs[Math.min(Math.max(oldIndex, 0), tabs.length - 1)]
          activePath = fallback?.path ?? null
        } else if (activePath && !tabs.some((tab) => tab.path === activePath)) {
          activePath = tabs[tabs.length - 1]?.path ?? null
        }
        const expanded: Record<string, boolean> = {}
        for (const [key, value] of Object.entries(state.expanded)) {
          if (!inDeletedSubtree(key)) expanded[key] = value
        }
        const dirs: Record<string, DirState> = {}
        for (const [key, value] of Object.entries(state.dirs)) {
          if (!inDeletedSubtree(key)) dirs[key] = value
        }
        return { ...state, tabs, activePath, expanded, dirs }
      })
      await Promise.all(Array.from(targets).map((dirPath) => loadDirectory(pid, dirPath, true)))
    },
    [collectLoadedDirectories, loadDirectory, updateProject],
  )

  const openCreateForm = useCallback(
    (kind: 'file' | 'directory') => {
      if (!projectId || replayReadOnly) return
      let prefix = selectedDirPrefix
      if (!prefix) {
        const current = buffer.getState()
        const activePath = current?.activePath
        if (activePath) {
          const parent = parentDirectoryOf(activePath)
          prefix = parent ? `${parent}/` : ''
        }
      }
      setEntryForm({ mode: kind === 'file' ? 'create-file' : 'create-folder', value: prefix })
      setEntryFormError(null)
    },
    [projectId, replayReadOnly, selectedDirPrefix],
  )

  const openRenameForm = useCallback(
    (entry: { path: string; kind: 'file' | 'directory' }) => {
      if (!projectId || replayReadOnly) return
      setEntryForm({
        mode: 'rename',
        value: entry.path,
        targetPath: entry.path,
        targetKind: entry.kind,
      })
      setEntryFormError(null)
    },
    [projectId, replayReadOnly],
  )

  const openDeleteDialog = useCallback(
    (entry: { path: string; kind: 'file' | 'directory' }) => {
      if (!projectId || replayReadOnly) return
      setDeleteTarget({ path: entry.path, kind: entry.kind, recursive: false })
      setDeleteError(null)
    },
    [projectId, replayReadOnly],
  )

  const submitEntryForm = useCallback(async () => {
    if (!projectId || !entryForm || entryFormBusy || replayReadOnly) return
    const value = entryForm.value.trim()
    if (!value) {
      setEntryFormError(entryForm.mode === 'rename' ? '请输入新的相对路径。' : '请输入相对路径。')
      return
    }
    setEntryFormBusy(true)
    setEntryFormError(null)
    try {
      if (entryForm.mode === 'rename') {
        const targetPath = entryForm.targetPath
        if (!targetPath) {
          setEntryFormError('缺少要重命名的目标路径。')
          return
        }
        const tab = buffer.getState().tabs.find((entry) => entry.path === targetPath)
        const expectedSha =
          entryForm.targetKind === 'file' && tab?.sha256 ? tab.sha256 : undefined
        const result = await renameWorkspaceEntry(
          conversationId,
          projectId,
          targetPath,
          value,
          expectedSha,
          locationId,
        )
        await applyRenamedEntry(projectId, result.previousPath, result.path, result.kind)
        toast.success('已重命名', `${result.previousPath} → ${result.path}`)
        setEntryForm(null)
      } else {
        const kind: 'file' | 'directory' = entryForm.mode === 'create-file' ? 'file' : 'directory'
        const result = await createWorkspaceEntry(conversationId, projectId, value, kind, '', locationId)
        await refreshAfterCreate(projectId, result.path, result.kind)
        toast.success(kind === 'file' ? '文件已创建' : '文件夹已创建', result.path)
        setEntryForm(null)
        if (kind === 'file') await openFile(projectId, result.path)
      }
    } catch (error) {
      const info = workspaceErrorInfo(error)
      setEntryFormError(
        info.diagnostic ? `${info.title}：${info.message}（${info.diagnostic}）` : `${info.title}：${info.message}`,
      )
    } finally {
      setEntryFormBusy(false)
    }
  }, [
    applyRenamedEntry,
    conversationId,
    entryForm,
    entryFormBusy,
    openFile,
    projectId,
    refreshAfterCreate,
    replayReadOnly,
    toast,
  ])

  const submitDelete = useCallback(async () => {
    if (!projectId || !deleteTarget || deleteBusy || replayReadOnly) return
    setDeleteBusy(true)
    setDeleteError(null)
    try {
      const tab =
        deleteTarget.kind === 'file'
          ? buffer.getState().tabs.find((entry) => entry.path === deleteTarget.path)
          : undefined
      const result = await deleteWorkspaceEntry(conversationId, projectId, deleteTarget.path, {
        expectedLocationId: locationId,
        expectedSha256: deleteTarget.kind === 'file' && tab?.sha256 ? tab.sha256 : undefined,
        recursive: deleteTarget.kind === 'directory' ? deleteTarget.recursive : undefined,
      })
      await applyDeletedEntry(projectId, result.path, result.kind)
      toast.success(
        '已删除',
        result.kind === 'directory'
          ? `${result.path} · ${result.deletedFiles} 个文件`
          : result.path,
      )
      setDeleteTarget(null)
    } catch (error) {
      const info = workspaceErrorInfo(error)
      setDeleteError(
        info.diagnostic ? `${info.title}：${info.message}（${info.diagnostic}）` : `${info.title}：${info.message}`,
      )
    } finally {
      setDeleteBusy(false)
    }
  }, [
    applyDeletedEntry,
    conversationId,
    deleteBusy,
    deleteTarget,
    projectId,
    replayReadOnly,
    toast,
  ])

  const forceReloadTree = useCallback(() => {
    if (!projectId) return
    refreshTree(projectId)
  }, [projectId, refreshTree])

  const promptTab = projectState?.tabs.find((tab) => tab.path === filePrompt?.path)
  const comparePath = filePrompt?.action === 'reload' || promptTab?.error?.conflict
    ? promptTab?.path
    : undefined
  useEffect(() => {
    if (!projectId || !comparePath) return
    let cancelled = false
    void readWorkspaceFile(conversationId, projectId, comparePath, locationId)
      .then((disk) => {
        if (!cancelled) setFilePrompt((prompt) => prompt && { ...prompt, disk })
      })
      .catch((error: unknown) => {
        const message = workspaceErrorInfo(error).message
        if (!cancelled) setFilePrompt((prompt) => prompt && { ...prompt, error: message })
      })
    return () => {
      cancelled = true
    }
  }, [conversationId, projectId, comparePath])

  const discardChanges = () => {
    if (!projectId || !filePrompt || !promptTab || filePrompt.busy) return
    if (filePrompt.action === 'close') {
      closeTab(projectId, promptTab.path, true)
    } else {
      const disk = filePrompt.disk
      if (!disk) return
      // setValue also clears this model's undo history, including discarded edits.
      const uri = runtime?.monaco.Uri.parse(modelPathFor(buffer, promptTab.path))
      if (uri) runtime?.monaco.editor.getModel(uri)?.setValue(disk.content)
      patchTab(projectId, promptTab.path, tabFromFile(disk))
    }
    setFilePrompt(null)
  }

  const saveAndClose = async () => {
    if (!projectId || !filePrompt || !promptTab || filePrompt.busy) return
    setFilePrompt({ ...filePrompt, busy: true })
    if (await saveTab(projectId, promptTab.path)) {
      closeTab(projectId, promptTab.path, true)
    } else {
      updateProject(projectId, (state) => ({ ...state, activePath: promptTab.path }))
    }
    setFilePrompt(null)
  }

  const activeTab = useMemo(() => {
    if (!projectState?.activePath) return null
    return projectState.tabs.find((tab) => tab.path === projectState.activePath) ?? null
  }, [projectState])
  const activePreviewSurface = activeTab ? previewSurfaceForPath(activeTab.path) : null
  const activeDelimitedKind = activeTab ? delimitedKindForPath(activeTab.path) : null
  const activeViewKey = activeTab && projectId ? `${projectId}\u0000${activeTab.path}` : ''
  useEffect(() => {
    if (activeViewKey) {
      panelRef.current?.querySelector('.ide-tab.is-active')?.scrollIntoView({ block: 'nearest', inline: 'nearest' })
    }
  }, [activeViewKey])
  const activeViewMode = resolveViewMode(
    activePreviewSurface,
    activeViewKey ? viewModes[activeViewKey] : undefined,
  )
  const setActiveViewMode = useCallback(
    (mode: IdeViewMode) => {
      if (!activeViewKey) return
      setViewModes((previous) =>
        previous[activeViewKey] === mode ? previous : { ...previous, [activeViewKey]: mode },
      )
    },
    [activeViewKey],
  )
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

  const activeTabPath = activeTab?.path ?? null

  // On return, external tools may have changed a clean file. Keep the old text
  // visible while reading, and never replace a tab that was edited in flight.
  useEffect(() => {
    if (!visible || !activeTabPath) return
    const original = buffer.getState().tabs.find((tab) => tab.path === activeTabPath)
    if (!original || original.loading || original.saving || hasUnsavedChanges(original)) return
    let current = true
    const stillUnchanged = () => current && buffer.getState().tabs.includes(original)
    void readWorkspaceFile(conversationId, projectId, activeTabPath, locationId)
      .then((file) => {
        if (!stillUnchanged() || (file.sha256 === original.sha256 && !original.error)) return
        patchTab(projectId, activeTabPath, tabFromFile(file))
      })
      .catch((error) => {
        if (stillUnchanged()) patchTab(projectId, activeTabPath, { error: workspaceErrorInfo(error) })
      })
    return () => { current = false }
  }, [visible, activeTabPath, buffer, conversationId, projectId, locationId, patchTab])

  const activeTabContent = activeTab?.content ?? ''
  const activeTabLoading = activeTab?.loading ?? false
  const activeLspLanguage = activeTab ? lspLanguageForIdePath(activeTab.path) : null
  const activeLspInfo = activeLspLanguage ? lspStatus?.languages[activeLspLanguage] ?? null : null
  const activeLspAvailable = activeLspInfo?.available === true
  const activeTabModelPath =
    projectId && activeTabPath ? modelPathFor(buffer, activeTabPath) : null
  const lspDiagKey = projectId && activeTabPath ? `${projectId}\u0000${activeTabPath}` : ''
  const refreshLsp = useCallback(() => setLspRefreshNonce((n) => n + 1), [])

  openLspTargetRef.current = (pid: string, targetPath: string) => {
    void openFile(pid, targetPath)
  }

  lspContextRef.current = {
    conversationId,
    locationId,
    projectId: projectId ?? null,
    activePath: activeTabPath,
    content: activeTabContent,
    language: activeLspLanguage,
    available: activeLspAvailable,
    modelUri: activeTabModelPath,
  }

  // Query real local language server availability for the selected project.
  useEffect(() => {
    if (!projectId) {
      lspStatusSeqRef.current += 1
      setLspStatus(null)
      setLspStatusError(null)
      setLspStatusLoading(false)
      setLspRuntimeError(null)
      setLspDiagState(null)
      return
    }
    const seq = ++lspStatusSeqRef.current
    let alive = true
    setLspStatus(null)
    setLspStatusError(null)
    setLspStatusLoading(true)
    setLspRuntimeError(null)
    void getWorkspaceLspStatus(conversationId, projectId)
      .then((result) => {
        if (!alive || seq !== lspStatusSeqRef.current) return
        setLspStatus(result)
        setLspStatusLoading(false)
      })
      .catch((error: unknown) => {
        if (!alive || seq !== lspStatusSeqRef.current) return
        const info = workspaceErrorInfo(error)
        setLspStatus(null)
        setLspStatusError(info.message)
        setLspStatusLoading(false)
      })
    return () => {
      alive = false
    }
  }, [conversationId, projectId, lspRefreshNonce])

  // Register Monaco providers backed by the workspace LSP bridge. Handlers read
  // the latest editor context from a ref and return nothing when unavailable,
  // so Monaco's built-in TS/JS/JSON/CSS services keep working unchanged.
  useEffect(() => {
    if (!runtime) return
    const monaco = runtime.monaco
    let disposed = false
    const reportError = (error: unknown) => {
      if (disposed) return
      setLspRuntimeError(workspaceErrorInfo(error).message)
    }
    const contextForModel = (model: MonacoApi.editor.ITextModel): LspProviderContext | null => {
      const context = lspContextRef.current
      if (!context || !context.projectId || !context.activePath || !context.language || !context.available) {
        return null
      }
      if (!context.modelUri || context.modelUri !== model.uri.toString()) return null
      return context
    }
    const disposables: Array<{ dispose: () => void }> = []
    for (const language of EXTERNAL_LSP_LANGUAGES) {
      disposables.push(
        monaco.languages.registerCompletionItemProvider(language, {
          triggerCharacters: ['.'],
          provideCompletionItems: async (model, position, _context, token) => {
            const ctx = contextForModel(model)
            if (!ctx || token.isCancellationRequested) return { suggestions: [] }
            const pid = ctx.projectId
            const filePath = ctx.activePath
            const docLanguage = ctx.language
            if (!pid || !filePath || !docLanguage) return { suggestions: [] }
            try {
              const result = await requestWorkspaceLsp(ctx.conversationId, {
                projectId: pid,
                path: filePath,
                content: ctx.content,
                expectedLocationId: ctx.locationId,
                language: docLanguage,
                method: 'completion',
                position: { line: position.lineNumber - 1, character: position.column - 1 },
              })
              if (token.isCancellationRequested || result.method !== 'completion') {
                return { suggestions: [] }
              }
              const word = model.getWordUntilPosition(position)
              const range = new monaco.Range(
                position.lineNumber,
                Math.max(1, position.column - word.word.length),
                position.lineNumber,
                position.column,
              )
              return {
                incomplete: result.isIncomplete,
                suggestions: result.items.map((item, index) => ({
                  label: item.label,
                  kind: monacoCompletionKind(monaco, item.kind),
                  insertText: item.insertText ?? item.label,
                  ...(item.detail ? { detail: item.detail } : {}),
                  ...(item.documentation ? { documentation: item.documentation } : {}),
                  range,
                  sortText: String(index).padStart(4, '0'),
                })),
              }
            } catch (error) {
              if (!token.isCancellationRequested) reportError(error)
              return { suggestions: [] }
            }
          },
        }),
      )
      disposables.push(
        monaco.languages.registerHoverProvider(language, {
          provideHover: async (model, position, token) => {
            const ctx = contextForModel(model)
            if (!ctx || token.isCancellationRequested) return null
            const pid = ctx.projectId
            const filePath = ctx.activePath
            const docLanguage = ctx.language
            if (!pid || !filePath || !docLanguage) return null
            try {
              const result = await requestWorkspaceLsp(ctx.conversationId, {
                projectId: pid,
                path: filePath,
                content: ctx.content,
                expectedLocationId: ctx.locationId,
                language: docLanguage,
                method: 'hover',
                position: { line: position.lineNumber - 1, character: position.column - 1 },
              })
              if (token.isCancellationRequested || result.method !== 'hover' || !result.hover) return null
              const range = result.hover.range
                ? new monaco.Range(
                    result.hover.range.startLine,
                    result.hover.range.startColumn,
                    result.hover.range.endLine,
                    result.hover.range.endColumn,
                  )
                : undefined
              return {
                contents: [{ value: result.hover.contents }],
                ...(range ? { range } : {}),
              }
            } catch (error) {
              if (!token.isCancellationRequested) reportError(error)
              return null
            }
          },
        }),
      )
      disposables.push(
        monaco.languages.registerDefinitionProvider(language, {
          provideDefinition: async (model, position, token) => {
            const ctx = contextForModel(model)
            if (!ctx || token.isCancellationRequested) return null
            const pid = ctx.projectId
            const filePath = ctx.activePath
            const docLanguage = ctx.language
            if (!pid || !filePath || !docLanguage) return null
            try {
              const result = await requestWorkspaceLsp(ctx.conversationId, {
                projectId: pid,
                path: filePath,
                content: ctx.content,
                expectedLocationId: ctx.locationId,
                language: docLanguage,
                method: 'definition',
                position: { line: position.lineNumber - 1, character: position.column - 1 },
              })
              if (token.isCancellationRequested || result.method !== 'definition') return null
              const opened = new Set<string>()
              const locations: MonacoApi.languages.Location[] = []
              for (const location of result.locations) {
                if (!location.path) continue
                const targetUri = monaco.Uri.parse(modelPathFor(buffer, location.path))
                if (location.path !== filePath && !opened.has(location.path)) {
                  opened.add(location.path)
                  openLspTargetRef.current(pid, location.path)
                }
                locations.push({
                  uri: targetUri,
                  range: new monaco.Range(
                    location.line,
                    location.column,
                    location.endLine,
                    location.endColumn,
                  ),
                })
              }
              return locations.length > 0 ? locations : null
            } catch (error) {
              if (!token.isCancellationRequested) reportError(error)
              return null
            }
          },
        }),
      )
    }
    return () => {
      disposed = true
      for (const disposable of disposables) disposable.dispose()
    }
  }, [runtime])

  // Debounced diagnostics sync for the active file; stale requests are ignored.
  useEffect(() => {
    if (!runtime || !projectId || !activeTabPath || activeTabLoading || !activeLspLanguage) return
    const monaco = runtime.monaco
    const modelUri = monaco.Uri.parse(activeTabModelPath ?? modelPathFor(buffer, activeTabPath))
    const seq = ++lspDiagSeqRef.current
    if (!activeLspAvailable) {
      const existing = monaco.editor.getModel(modelUri)
      if (existing) monaco.editor.setModelMarkers(existing, LSP_MARKER_OWNER, [])
      setLspDiagState(null)
      return
    }
    let cancelled = false
    let timer = 0
    let attempts = 0
    let timeoutRetries = 0
    const run = () => {
      if (cancelled || seq !== lspDiagSeqRef.current) return
      const editorModel = editorRef.current?.getModel()
      const model =
        editorModel && editorModel.uri.toString() === modelUri.toString()
          ? editorModel
          : monaco.editor.getModel(modelUri)
      if (!model) {
        attempts += 1
        if (attempts < 6) timer = window.setTimeout(run, 120)
        return
      }
      setLspDiagState({ key: lspDiagKey, phase: 'syncing', detail: null })
      void syncWorkspaceLspDiagnostics(conversationId, {
        projectId,
        expectedLocationId: locationId,
        path: activeTabPath,
        content: activeTabContent,
        language: activeLspLanguage,
      })
        .then((result) => {
          if (cancelled || seq !== lspDiagSeqRef.current) return
          // Slow servers (e.g. jdtls on first Java import) may need a few
          // seconds before publishing diagnostics. Retry twice quietly before
          // surfacing an honest timeout status.
          if (result.timedOut && timeoutRetries < 2) {
            timeoutRetries += 1
            timer = window.setTimeout(run, 1200)
            return
          }
          const nextMarkers = result.diagnostics.map((diagnostic) => ({
            startLineNumber: diagnostic.line,
            startColumn: diagnostic.column,
            endLineNumber: Math.max(diagnostic.endLine, diagnostic.line),
            endColumn: Math.max(diagnostic.endColumn, diagnostic.column),
            message: diagnostic.message,
            severity: monacoSeverityFor(monaco, diagnostic.severity),
            source: diagnostic.source ?? result.server,
            ...(diagnostic.code !== null ? { code: String(diagnostic.code) } : {}),
          }))
          monaco.editor.setModelMarkers(model, LSP_MARKER_OWNER, nextMarkers)
          setLspRuntimeError(null)
          setLspDiagState({
            key: lspDiagKey,
            phase: result.timedOut ? 'timeout' : 'ready',
            detail: result.timedOut ? '语言服务器诊断超时' : null,
          })
        })
        .catch((error: unknown) => {
          if (cancelled || seq !== lspDiagSeqRef.current) return
          monaco.editor.setModelMarkers(model, LSP_MARKER_OWNER, [])
          const info = workspaceErrorInfo(error)
          setLspRuntimeError(info.message)
          setLspDiagState({ key: lspDiagKey, phase: 'error', detail: info.message })
        })
    }
    timer = window.setTimeout(run, 350)
    return () => {
      cancelled = true
      window.clearTimeout(timer)
    }
  }, [
    conversationId,
    projectId,
    activeTabPath,
    activeTabContent,
    activeTabLoading,
    activeLspLanguage,
    activeLspAvailable,
    activeTabModelPath,
    lspDiagKey,
    runtime,
    lspRefreshNonce,
  ])

  // Keep the latest save actions available to keyboard shortcuts and Monaco
  // commands without re-registering them on every keystroke.
  saveRef.current = () => {
    if (!projectId || !activeTab) return
    void saveTab(projectId, activeTab.path)
  }
  saveAllRef.current = () => {
    if (!projectId) return
    void saveAllTabs(projectId)
  }

  const needsMonaco = Boolean(
    activeTab &&
      !activeTab.loading &&
      (activeViewMode === 'edit' || activeViewMode === 'split'),
  )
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
      if (event.isComposing || event.defaultPrevented || filePrompt || deleteTarget || helpOpen) return
      const panel = panelRef.current
      if (!panel?.getClientRects().length || !(event.target instanceof Node)) return
      if (!(panel.closest('#hBench') ?? panel).contains(event.target)) return
      const key = event.key.toLowerCase()
      if (key === 's') {
        if (event.shiftKey) {
          event.preventDefault()
          event.stopPropagation()
          saveAllRef.current()
          return
        }
        if (!activeTab || activeTab.loading) return
        event.preventDefault()
        event.stopPropagation()
        saveRef.current()
      } else if (key === 'p' && !event.shiftKey) {
        event.preventDefault()
        setTreeVisible(true)
        window.requestAnimationFrame(() => {
          searchInputRef.current?.focus()
          searchInputRef.current?.select()
        })
      }
    }
    window.addEventListener('keydown', onKeyDown, true)
    return () => window.removeEventListener('keydown', onKeyDown, true)
  }, [activeTab, filePrompt, deleteTarget, helpOpen])

  const store = useStudioStore()
  const requestedFile = useStudio((state) => state.benchSection)
  const focusRequestedFile = useCallback(() => {
    const { benchSection, activeTab: current, benchTab, benchOpen } = store.getState()
    if (!editorRef.current || !benchOpen || benchTab !== 'editor' || current !== conversationId) return
    if (typeof benchSection !== 'object' || benchSection.locationId !== locationId) return
    if (benchSection.path !== buffer.getState().activePath) return
    editorRef.current.focus()
    store.setBenchTab('editor')
  }, [buffer, conversationId, locationId, store])

  useEffect(() => {
    if (!visible || typeof requestedFile !== 'object' || requestedFile.locationId !== locationId) return
    if (!needsMonaco) setActiveViewMode('edit')
    else focusRequestedFile()
  }, [visible, requestedFile, locationId, needsMonaco, setActiveViewMode, focusRequestedFile])

  const onEditorMount = useCallback(
    (editor: Parameters<NonNullable<EditorProps['onMount']>>[0], monaco: Monaco) => {
      editorRef.current = editor
      monacoRef.current = monaco
      editor.addCommand(monaco.KeyMod.CtrlCmd | monaco.KeyCode.KeyS, () => {
        saveRef.current()
      })
      editor.addCommand(monaco.KeyMod.CtrlCmd | monaco.KeyMod.Shift | monaco.KeyCode.KeyS, () => {
        saveAllRef.current()
      })
      editor.addCommand(monaco.KeyMod.Shift | monaco.KeyMod.Alt | monaco.KeyCode.KeyF, () => {
        formatRef.current()
      })
      const rememberModel = () => {
        const model = editor.getModel()
        const filePath = buffer.getState().activePath
        if (filePath && model) buffer.models.set(filePath, model)
        refreshMarkers()
      }
      const modelListener = editor.onDidChangeModel(rememberModel)
      editor.onDidDispose(() => {
        modelListener.dispose()
        if (editorRef.current === editor) {
          editorRef.current = null
          monacoRef.current = null
        }
      })
      rememberModel()
      focusRequestedFile()
    },
    [buffer, refreshMarkers, focusRequestedFile],
  )

  const formatActiveDocument = useCallback(() => {
    if (replayReadOnly) return
    const editor = editorRef.current
    const model = editor?.getModel()
    if (!editor || !model) return
    // Monaco 0.58 only registers range formatters for the TypeScript worker;
    // running formatDocument still falls back to them via the synthetic
    // document formatter, so do not gate on action.isSupported().
    if (!FORMATTABLE_LANGUAGES.has(model.getLanguageId())) {
      toast.info(
        '当前文件不支持内置格式化',
        '内置文档格式化适用于 TypeScript/JavaScript、JSON、CSS/SCSS/LESS 与 HTML。',
      )
      return
    }
    const action = editor.getAction('editor.action.formatDocument')
    if (!action) {
      toast.info('当前编辑器尚未提供格式化操作，请稍后重试。')
      return
    }
    void Promise.resolve(action.run()).catch(() => undefined)
  }, [replayReadOnly, toast])
  formatRef.current = formatActiveDocument

  const openFindReplace = useCallback(() => {
    const editor = editorRef.current
    if (!editor?.getModel()) return
    const action =
      editor.getAction('editor.action.startFindReplaceAction') ?? editor.getAction('actions.find')
    if (action) void Promise.resolve(action.run()).catch(() => undefined)
  }, [])

  const editorOptions = useMemo<EditorProps['options']>(
    () => ({
      readOnly: replayReadOnly,
      readOnlyMessage: { value: '历史回放为只读，不能编辑或保存文件。' },
      automaticLayout: true,
      fontFamily: studioCodeFont(),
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
      quickSuggestions: { other: 'on', comments: 'off', strings: 'off' },
      suggestOnTriggerCharacters: true,
      acceptSuggestionOnEnter: 'on',
      tabCompletion: 'on',
      wordBasedSuggestions: 'matchingDocuments',
      parameterHints: { enabled: true },
      hover: { enabled: 'on', delay: 180, sticky: true },
      gotoLocation: { multiple: 'goto', multipleDefinitions: 'goto' },
    }),
    [reducedMotion, replayReadOnly],
  )

  const workspace = projectState.workspace
  const rootDir = projectState.dirs['']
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
  const canSaveAll = Boolean(
    projectId && !replayReadOnly && dirtyPaths.size > 0 && !(projectState?.tabs ?? []).some((tab) => tab.saving),
  )
  const monacoTheme = theme === 'light' ? 'matrix-light' : 'matrix-dark'
  const pathSegments = activeTab ? activeTab.path.split('/') : []
  const lspPill: LspPillState | null = (() => {
    if (!activeTab || activeTab.loading) return null
    if (activeLspLanguage) {
      const label = LSP_LANGUAGE_LABELS[activeLspLanguage]
      const builtinTs = activeLspLanguage === 'typescript' || activeLspLanguage === 'javascript'
      if (lspStatusLoading && !lspStatus) {
        return {
          tone: 'is-pending',
          label: `LSP: ${label} 检测中`,
          title: `正在检测本地 ${label} 语言服务器…`,
        }
      }
      if (lspStatusError || (!lspStatus && !lspStatusLoading)) {
        return {
          tone: builtinTs ? 'is-builtin' : 'is-unavailable',
          label: builtinTs ? `LSP: ${label} 内置` : `LSP: ${label} 状态未知`,
          title: lspStatusError
            ? `无法读取语言服务器状态：${lspStatusError}${builtinTs ? '（Monaco 内置 TS/JS 仍可用）' : '（编辑与保存不受影响）'}`
            : '无法读取语言服务器状态。',
        }
      }
      const info = activeLspInfo
      if (!info) {
        return {
          tone: 'is-pending',
          label: `LSP: ${label} 检测中`,
          title: `正在检测本地 ${label} 语言服务器…`,
        }
      }
      if (!info.available) {
        const reasonText = info.reason === 'invalid_override' ? '配置无效' : '未安装'
        if (builtinTs) {
          return {
            tone: 'is-builtin',
            label: `LSP: ${label} 内置`,
            title: `未启用外部 ${label} 语言服务器（${reasonText}）；Monaco 内置 TS/JS 服务仍提供诊断、补全、悬停与跳转定义，编辑与保存不受影响。`,
          }
        }
        return {
          tone: 'is-unavailable',
          label: `LSP: ${label} ${reasonText}`,
          title:
            info.reason === 'invalid_override'
              ? `环境变量覆盖的 ${label} 命令格式无效；编辑与保存不受影响，补全/悬停/跳转定义不可用。提示：${LSP_INSTALL_HINTS[activeLspLanguage]}。`
              : `未在本地检测到 ${label} 语言服务器；编辑与保存不受影响，补全/悬停/跳转定义不可用。提示：${LSP_INSTALL_HINTS[activeLspLanguage]}。`,
        }
      }
      const diagTimedOut = lspDiagState?.key === lspDiagKey && lspDiagState.phase === 'timeout'
      const runtimeFailed = Boolean(lspRuntimeError)
      const suffix = runtimeFailed ? ' · 请求失败' : diagTimedOut ? ' · 诊断超时' : ''
      const versionText = info.version ? ` v${info.version}` : ''
      const titleParts = [
        `本地服务器：${info.serverName ?? info.command ?? label}${versionText}`,
        info.session?.pid ? `PID ${info.session.pid}` : '尚未启动会话',
        builtinTs ? 'Monaco 内置 TS/JS 同时可用' : null,
        '诊断随内容变化防抖同步；补全 / 悬停 / 转到定义由本地语言服务器提供',
        runtimeFailed && lspRuntimeError ? `最近错误：${lspRuntimeError}` : null,
      ].filter((part): part is string => Boolean(part))
      return {
        tone: runtimeFailed || diagTimedOut ? 'is-warn' : 'is-available',
        label: `LSP: ${label} 可用${suffix}`,
        title: titleParts.join(' · '),
      }
    }
    const builtin = BUILTIN_LANGUAGE_LABELS[fileLanguage]
    if (builtin) {
      return {
        tone: 'is-builtin',
        label: `LSP: ${builtin} 内置`,
        title: '由 Monaco 本地 worker 提供诊断、补全、悬停与跳转定义。',
      }
    }
    return {
      tone: 'is-unavailable',
      label: 'LSP: 未启用',
      title: '当前文件类型没有可用的语言服务；编辑与保存不受影响。',
    }
  })()

  const trimmedQuery = searchQuery.trim()
  const searchActive = trimmedQuery.length > 0
  const affectedDrafts = deleteTarget
    ? [...dirtyPaths].filter((path) => deleteTarget.kind === 'directory'
        ? isUnderPath(path, deleteTarget.path)
        : path === deleteTarget.path)
    : []
  let statusText = '未打开文件'
  if (activeTab) {
    if (activeTab.loading) statusText = '正在读取…'
    else if (activeTab.saving) statusText = '正在保存…'
    else if (activeTab.error?.conflict) statusText = '保存冲突'
    else if (dirty) statusText = '未保存'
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
          readOnly={replayReadOnly}
          onToggleDir={(dirPath) => toggleDirectory(projectId, dirPath)}
          onOpenFile={(entry) => openTreeEntry(projectId, entry)}
          onRetryDir={(dirPath) => retryDirectory(projectId, dirPath)}
          onRename={openRenameForm}
          onDelete={openDeleteDialog}
        />
        {rootDir.truncated ? (
          <div className="ide-tree-truncated">条目过多，仅显示前 400 项</div>
        ) : null}
      </>
    )
  }

  const renderEditorSurface = () => {
    if (activeTab && runtime && !runtimeError) {
      return (
        <runtime.Editor
          height="100%"
          width="100%"
          path={modelPathFor(buffer, activeTab.path)}
          language={fileLanguage}
          theme={monacoTheme}
          value={activeTab.content}
          keepCurrentModel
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
      )
    }
    if (runtimeError) {
      return (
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
      )
    }
    return (
      <div className="ide-editor-loading" role="status">
        <LoaderCircle size={16} className="mt-spin" aria-hidden="true" />
        <span>正在加载编辑器…</span>
      </div>
    )
  }

  const viewSwitch =
    activeTab && !activeTab.loading && activePreviewSurface ? (
      <div className="ide-view-switch" role="group" aria-label="视图切换">
        {activePreviewSurface === 'markdown' ? (
          <>
            <button
              type="button"
              className={`ide-view-btn${activeViewMode === 'edit' ? ' is-active' : ''}`}
              aria-pressed={activeViewMode === 'edit'}
              onClick={() => setActiveViewMode('edit')}
              title="编辑 Markdown 源码"
            >
              <Pencil size={12} aria-hidden="true" />
              <span>编辑</span>
            </button>
            <button
              type="button"
              className={`ide-view-btn${activeViewMode === 'split' ? ' is-active' : ''}`}
              aria-pressed={activeViewMode === 'split'}
              onClick={() => setActiveViewMode('split')}
              title="编辑并预览（分栏）"
            >
              <Columns2 size={12} aria-hidden="true" />
              <span>分栏</span>
            </button>
            <button
              type="button"
              className={`ide-view-btn${activeViewMode === 'preview' ? ' is-active' : ''}`}
              aria-pressed={activeViewMode === 'preview'}
              onClick={() => setActiveViewMode('preview')}
              title="预览 Markdown"
            >
              <Eye size={12} aria-hidden="true" />
              <span>预览</span>
            </button>
          </>
        ) : (
          <>
            <button
              type="button"
              className={`ide-view-btn${activeViewMode === 'edit' ? ' is-active' : ''}`}
              aria-pressed={activeViewMode === 'edit'}
              onClick={() => setActiveViewMode('edit')}
              title="编辑源码"
            >
              <Pencil size={12} aria-hidden="true" />
              <span>编辑</span>
            </button>
            <button
              type="button"
              className={`ide-view-btn${activeViewMode === 'table' ? ' is-active' : ''}`}
              aria-pressed={activeViewMode === 'table'}
              onClick={() => setActiveViewMode('table')}
              title={activeDelimitedKind === 'tsv' ? 'TSV 表格预览' : 'CSV 表格预览'}
            >
              <Table2 size={12} aria-hidden="true" />
              <span>表格</span>
            </button>
          </>
        )}
      </div>
    ) : null

  return (
    <div className="mt ide" aria-label="代码编辑器" ref={panelRef}>
      <div className="ide-bar">
        <div className="ide-bar__main ide-scope">
          {projectPicker}
          <span className="ide-workspace-chip" title={checkoutLabel(workspace) + ' · ' + workspace.rootLabel}>
            <GitBranch size={13} aria-hidden="true" />
            <span className="ide-chip-kind">{rootKindLabel(workspace.rootKind)}</span>
            <span className="ellipsis">{workspace.branch || workspace.rootLabel}</span>
          </span>
        </div>
        <div className="ide-bar__main">
          <button
            type="button"
            className="icon ide-icon-btn"
            aria-expanded={treeVisible}
            aria-controls="ide-files"
            aria-label={treeVisible ? '收起文件树' : '展开文件树'}
            title={treeVisible ? '收起文件树' : '展开文件树'}
            onClick={() => setTreeVisible((shown) => !shown)}
          >
            {treeVisible ? <PanelLeftClose size={15} aria-hidden="true" /> : <PanelLeftOpen size={15} aria-hidden="true" />}
          </button>
          {viewSwitch}
          <span className="ide-bar__spacer" />
          <div className="ide-bar__tools" role="group" aria-label="编辑器工具">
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
              className="icon ide-icon-btn"
              onClick={() => {
                if (projectId) void saveAllTabs(projectId)
              }}
              disabled={!canSaveAll}
              title={replayReadOnly ? '历史回放为只读，不能保存' : '保存全部未保存文件（Ctrl+Shift+S）'}
              aria-label="保存全部"
            >
              <SaveAll size={14} aria-hidden="true" />
            </button>
            <button
              type="button"
              className="icon ide-icon-btn"
              onClick={formatActiveDocument}
              disabled={!activeTab || activeTab.loading || replayReadOnly || !needsMonaco}
              title="格式化文档（Shift+Alt+F）"
              aria-label="格式化文档"
            >
              <AlignLeft size={14} aria-hidden="true" />
            </button>
            <button
              type="button"
              className="icon ide-icon-btn"
              onClick={openFindReplace}
              disabled={!activeTab || activeTab.loading || !needsMonaco}
              title="查找与替换（Ctrl+F / Ctrl+H）"
              aria-label="查找与替换"
            >
              <Search size={14} aria-hidden="true" />
            </button>
            <button
              type="button"
              className="icon ide-icon-btn"
              onClick={() => setHelpOpen(true)}
              title="快捷键帮助"
              aria-label="快捷键帮助"
            >
              <Keyboard size={14} aria-hidden="true" />
            </button>
          </div>
          <button
            type="button"
            className="mt-btn mt-primary ide-save-btn"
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
      </div>

      <div className="ide-body">
        <aside id="ide-files" className="ide-sidebar" aria-label="工作树文件" hidden={!treeVisible}>
          <div className="ide-search">
            <Search size={14} aria-hidden="true" />
            <input
              ref={searchInputRef}
              type="search"
              value={searchQuery}
              onChange={(event) => setSearchQuery(event.target.value)}
              onKeyDown={(event: ReactKeyboardEvent<HTMLInputElement>) => {
                if (event.nativeEvent.isComposing) return
                if (event.key === 'Escape') {
                  event.preventDefault()
                  event.stopPropagation()
                  setSearchQuery('')
                  editorRef.current?.focus()
                  return
                }
                if (
                  event.key === 'Enter' &&
                  !search.loading &&
                  search.items.length > 0 &&
                  projectId
                ) {
                  event.preventDefault()
                  const first = search.items[0]
                  if (first) {
                    setSearchQuery('')
                    void openFile(projectId, first.path)
                  }
                }
              }}
              placeholder="搜索文件…"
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
            <div className="ide-sidebar-head-actions" role="group" aria-label="文件树操作">
              <button
                type="button"
                className="icon ide-icon-btn"
                onClick={() => openCreateForm('file')}
                disabled={!projectId || replayReadOnly || entryFormBusy}
                title="新建文件"
                aria-label="新建文件"
              >
                <FilePlus size={13} aria-hidden="true" />
              </button>
              <button
                type="button"
                className="icon ide-icon-btn"
                onClick={() => openCreateForm('directory')}
                disabled={!projectId || replayReadOnly || entryFormBusy}
                title="新建文件夹"
                aria-label="新建文件夹"
              >
                <FolderPlus size={13} aria-hidden="true" />
              </button>
              <button
                type="button"
                className="icon ide-icon-btn"
                onClick={forceReloadTree}
                disabled={!projectId || refreshing || Boolean(rootDir?.loading)}
                title="刷新文件树（保留展开与草稿状态）"
                aria-label="刷新文件树"
              >
                <RefreshCw
                  size={13}
                  className={refreshing || rootDir?.loading ? 'mt-spin' : undefined}
                  aria-hidden="true"
                />
              </button>
            </div>
          </div>
          <div className="ide-sidebar-scroll">
            {entryForm ? (
              <form
                className="ide-entry-form"
                onSubmit={(event) => {
                  event.preventDefault()
                  void submitEntryForm()
                }}
              >
                <label className="ide-entry-form__label" htmlFor="ide-entry-path">
                  {entryForm.mode === 'rename'
                    ? `重命名 ${entryForm.targetPath ?? ''}`
                    : entryForm.mode === 'create-file'
                      ? '新建文件'
                      : '新建文件夹'}
                </label>
                <input
                  id="ide-entry-path"
                  className="ide-entry-form__input"
                  value={entryForm.value}
                  onChange={(event) => {
                    setEntryForm((current) =>
                      current ? { ...current, value: event.target.value } : current,
                    )
                    if (entryFormError) setEntryFormError(null)
                  }}
                  onKeyDown={(event: ReactKeyboardEvent<HTMLInputElement>) => {
                    if (event.key === 'Escape' && !entryFormBusy) {
                      event.preventDefault()
                      setEntryForm(null)
                      setEntryFormError(null)
                    }
                  }}
                  placeholder={
                    entryForm.mode === 'create-folder' ? '例如 src/components' : '例如 src/new-file.ts'
                  }
                  aria-label="相对路径"
                  autoComplete="off"
                  spellCheck={false}
                  autoFocus
                  disabled={entryFormBusy}
                />
                {entryFormError ? (
                  <div className="ide-entry-form__error" role="alert">
                    {entryFormError}
                  </div>
                ) : null}
                <div className="ide-entry-form__actions">
                  <button type="submit" className="mt-btn mt-primary" disabled={entryFormBusy}>
                    {entryFormBusy ? (
                      <LoaderCircle size={12} className="mt-spin" aria-hidden="true" />
                    ) : (
                      <Check size={12} aria-hidden="true" />
                    )}
                    <span>{entryForm.mode === 'rename' ? '重命名' : '创建'}</span>
                  </button>
                  <button
                    type="button"
                    className="mt-btn"
                    disabled={entryFormBusy}
                    onClick={() => {
                      setEntryForm(null)
                      setEntryFormError(null)
                    }}
                  >
                    取消
                  </button>
                </div>
              </form>
            ) : null}
            {renderSidebarContent()}
          </div>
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
                    disabled={tab.saving || tab.loading}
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

          {activeTab ? (
            <nav className="ide-crumbs" aria-label="当前文件路径">
              <span className="ide-crumb ide-crumb--root" title={checkoutLabel(workspace)}>
                {workspace.projectCode}
              </span>
              {pathSegments.map((segment, index) => (
                <span className="ide-crumb" key={`${index}-${segment}`}>
                  {workspace?.rootLabel || index > 0 ? (
                    <ChevronRight size={11} aria-hidden="true" />
                  ) : null}
                  <span
                    className={`ide-crumb__label${index === pathSegments.length - 1 ? ' is-current' : ''}`}
                    title={pathSegments.slice(0, index + 1).join('/')}
                  >
                    {segment}
                  </span>
                </span>
              ))}
            </nav>
          ) : null}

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
                    ? () => void reloadTab(projectId, activeTab.path)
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
                  在文件树中打开文件，或按 Ctrl+P 搜索。按 Ctrl+S 保存到工作树。
                </span>
              </div>
            ) : activeTab.loading ? (
              <div className="ide-editor-loading" role="status">
                <LoaderCircle size={16} className="mt-spin" aria-hidden="true" />
                <span>正在读取 {activeTab.path}…</span>
              </div>
            ) : activeViewMode === 'split' && activePreviewSurface === 'markdown' ? (
              <div className="ide-workspace-view is-split">
                <div className="ide-code-pane">{renderEditorSurface()}</div>
                <MarkdownPreview
                  content={activeTab.content}
                  conflict={activeTab.error?.conflict === true}
                  dirty={dirty}
                />
              </div>
            ) : activeViewMode === 'preview' && activePreviewSurface === 'markdown' ? (
              <div className="ide-workspace-view is-preview">
                <MarkdownPreview
                  content={activeTab.content}
                  conflict={activeTab.error?.conflict === true}
                  dirty={dirty}
                />
              </div>
            ) : activeViewMode === 'table' && activeDelimitedKind ? (
              <div className="ide-workspace-view is-table">
                <DelimitedPreview
                  content={activeTab.content}
                  kind={activeDelimitedKind}
                  conflict={activeTab.error?.conflict === true}
                  dirty={dirty}
                />
              </div>
            ) : (
              renderEditorSurface()
            )}
          </div>

          <div className="ide-status" aria-live="polite">
            <span className="ide-status__path ellipsis" title={checkoutLabel(workspace)}>
              {workspace.projectCode} · {workspace.branch || rootKindLabel(workspace.rootKind)}
            </span>
            <span className="ide-status__fill" />
            {activeTab && !activeTab.loading ? (
              <>
                <span className="ide-status__optional">{formatSize(activeTab.size)}</span>
                <span className="ide-status__optional">{countLines(activeTab.content)} 行</span>
                <span className="ide-status__optional">{fileLanguage}</span>
              </>
            ) : null}
            {activeTab && !activeTab.loading && lspPill ? (
              <span className={`ide-lsp-pill ${lspPill.tone}`} title={lspPill.title}>
                <span className="ide-lsp-pill__dot" aria-hidden="true" />
                <span className="ide-lsp-pill__label">{lspPill.label}</span>
                {activeLspAvailable && lspDiagState?.key === lspDiagKey && lspDiagState.phase === 'syncing' ? (
                  <LoaderCircle size={11} className="mt-spin" aria-hidden="true" />
                ) : null}
                <button
                  type="button"
                  className="ide-lsp-pill__refresh"
                  onClick={refreshLsp}
                  disabled={lspStatusLoading || !projectId}
                  aria-label="刷新语言服务器状态"
                  title="刷新语言服务器状态"
                >
                  <RefreshCw
                    size={11}
                    className={lspStatusLoading ? 'mt-spin' : undefined}
                    aria-hidden="true"
                  />
                </button>
              </span>
            ) : null}
            {activeTab && !activeTab.loading ? (
              <span
                className="ide-markers"
                title={`诊断：${markers.errors} 个错误，${markers.warnings} 个警告，${markers.infos} 条提示`}
                aria-label={`诊断：${markers.errors} 个错误，${markers.warnings} 个警告`}
              >
                <span className={`ide-markers__item${markers.errors > 0 ? ' is-error' : ''}`}>
                  <CircleAlert size={11} aria-hidden="true" />
                  <span>{markers.errors}</span>
                </span>
                <span className={`ide-markers__item${markers.warnings > 0 ? ' is-warning' : ''}`}>
                  <AlertTriangle size={11} aria-hidden="true" />
                  <span>{markers.warnings}</span>
                </span>
              </span>
            ) : null}
            <span className={`ide-status__state${dirty ? ' is-dirty' : ''}${activeTab?.error?.conflict ? ' is-conflict' : ''}`}>
              {statusText}
            </span>
          </div>
        </section>
      </div>

      {filePrompt && promptTab ? (
        <ModalDialog
          title={comparePath ? '比较磁盘版本与本地草稿' : '要保存更改吗？'}
          subtitle={promptTab.path}
          size={comparePath ? 'wide' : 'narrow'}
          className="ide-file-dialog"
          onClose={() => setFilePrompt(null)}
          busy={filePrompt.busy}
          footer={
            <>
              <button type="button" className="btn" disabled={filePrompt.busy} onClick={() => setFilePrompt(null)}>
                取消
              </button>
              <button
                type="button"
                className="btn cf-btn-danger"
                disabled={filePrompt.busy || Boolean(comparePath && !filePrompt.disk)}
                onClick={discardChanges}
              >
                {filePrompt.action === 'close' ? '放弃并关闭' : '采用磁盘版本'}
              </button>
              {!comparePath ? (
                <button type="button" className="btn primary" disabled={filePrompt.busy} onClick={() => void saveAndClose()}>
                  {filePrompt.busy ? '保存中…' : '保存并关闭'}
                </button>
              ) : null}
            </>
          }
        >
          {comparePath ? (
            filePrompt.error ? (
              <div role="alert">无法读取磁盘版本，已保留草稿。{filePrompt.error}</div>
            ) : filePrompt.disk ? (
              <>
                <div className="ide-compare-head">
                  <strong>磁盘版本</strong>
                  <strong>本地草稿</strong>
                </div>
                {runtime ? (
                  <runtime.DiffEditor
                    original={filePrompt.disk.content}
                    modified={promptTab.content}
                    keepCurrentOriginalModel
                    keepCurrentModifiedModel
                    onMount={(editor) => {
                      // Monaco 0.58 requires the diff widget to detach before its models are disposed.
                      const models = editor.getModel()
                      editor.onDidDispose(() => {
                        queueMicrotask(() => {
                          models?.original.dispose()
                          models?.modified.dispose()
                        })
                      })
                    }}
                    language={languageForPath(promptTab.path)}
                    theme={monacoTheme}
                    height="min(48vh, 460px)"
                    options={{
                      automaticLayout: true,
                      readOnly: true,
                      renderSideBySide: true,
                      useInlineViewWhenSpaceIsLimited: false,
                      ignoreTrimWhitespace: false,
                      renderIndicators: true,
                      scrollBeyondLastLine: false,
                      minimap: { enabled: false },
                      wordWrap: 'on',
                    }}
                  />
                ) : (
                  <div className="ide-compare-head">
                    <pre>{filePrompt.disk.content}</pre>
                    <pre>{promptTab.content}</pre>
                  </div>
                )}
                <p>取消可继续编辑本地草稿。{filePrompt.action === 'close' ? '放弃并关闭' : '采用磁盘版本'}会清除草稿和撤销记录。</p>
              </>
            ) : <div role="status">正在读取磁盘版本…</div>
          ) : (
            <p>放弃并关闭会清除这个文件的未保存更改和撤销记录。</p>
          )}
        </ModalDialog>
      ) : null}

      {deleteTarget ? (
        <div
          className="ide-modal-backdrop"
          role="presentation"
          onClick={(event) => {
            if (event.target === event.currentTarget && !deleteBusy) setDeleteTarget(null)
          }}
        >
          <div
            className="ide-modal"
            role="alertdialog"
            aria-modal="true"
            aria-labelledby="ide-delete-title"
            aria-describedby="ide-delete-desc"
          >
            <div className="ide-modal__head">
              <span className="ide-modal__icon is-danger" aria-hidden="true">
                <Trash2 size={16} />
              </span>
              <div className="ide-modal__heading">
                <h3 id="ide-delete-title">
                  {deleteTarget.kind === 'directory' ? '删除文件夹' : '删除文件'}
                </h3>
                <code className="ide-modal__path">{deleteTarget.path}</code>
              </div>
              <button
                type="button"
                className="icon ide-icon-btn ide-modal__close"
                onClick={() => setDeleteTarget(null)}
                disabled={deleteBusy}
                aria-label="关闭删除确认"
                title="关闭"
              >
                <X size={14} aria-hidden="true" />
              </button>
            </div>
            <p id="ide-delete-desc" className="ide-modal__text">
              {deleteTarget.kind === 'directory'
                ? '默认只删除空文件夹。勾选下方选项会一并删除其中的全部内容，删除后无法撤销。'
                : '确认删除这个文件？删除后无法撤销。'}
            </p>
            {affectedDrafts.length > 0 ? (
              <div className="ide-modal__warn" role="note">
                <AlertTriangle size={13} aria-hidden="true" />
                <span>{affectedDrafts.length} 个文件还有未保存的更改，删除后会一并丢弃。{affectedDrafts.join('、')}</span>
              </div>
            ) : null}
            {deleteTarget.kind === 'directory' ? (
              <label className="ide-modal__check">
                <input
                  type="checkbox"
                  checked={deleteTarget.recursive}
                  disabled={deleteBusy}
                  onChange={(event) =>
                    setDeleteTarget((current) =>
                      current ? { ...current, recursive: event.target.checked } : current,
                    )
                  }
                />
                <span>同时删除全部文件和子文件夹</span>
              </label>
            ) : null}
            {deleteError ? (
              <div className="ide-modal__error" role="alert">
                <CircleAlert size={13} aria-hidden="true" />
                <span>{deleteError}</span>
              </div>
            ) : null}
            <div className="ide-modal__actions">
              <button
                type="button"
                className="mt-btn"
                disabled={deleteBusy}
                onClick={() => setDeleteTarget(null)}
              >
                取消
              </button>
              <button
                type="button"
                className="mt-btn ide-danger-btn"
                disabled={deleteBusy}
                onClick={() => void submitDelete()}
              >
                {deleteBusy ? (
                  <LoaderCircle size={13} className="mt-spin" aria-hidden="true" />
                ) : (
                  <Trash2 size={13} aria-hidden="true" />
                )}
                <span>{deleteBusy ? '删除中…' : deleteTarget.recursive ? '删除文件夹及全部内容' : '确认删除'}</span>
              </button>
            </div>
          </div>
        </div>
      ) : null}

      {helpOpen ? (
        <div
          className="ide-modal-backdrop"
          role="presentation"
          onClick={(event) => {
            if (event.target === event.currentTarget) setHelpOpen(false)
          }}
        >
          <div
            className="ide-modal ide-modal--help"
            role="dialog"
            aria-modal="true"
            aria-labelledby="ide-help-title"
          >
            <div className="ide-modal__head">
              <span className="ide-modal__icon" aria-hidden="true">
                <Keyboard size={16} />
              </span>
              <div className="ide-modal__heading">
                <h3 id="ide-help-title">快捷键与内置语言能力</h3>
              </div>
              <button
                type="button"
                className="icon ide-icon-btn ide-modal__close"
                onClick={() => setHelpOpen(false)}
                aria-label="关闭快捷键帮助"
                title="关闭"
              >
                <X size={14} aria-hidden="true" />
              </button>
            </div>
            <dl className="ide-shortcuts">
              {EDITOR_SHORTCUTS.map((shortcut) => (
                <div className="ide-shortcuts__row" key={shortcut.keys}>
                  <dt>
                    <kbd>{shortcut.keys}</kbd>
                  </dt>
                  <dd>{shortcut.label}</dd>
                </div>
              ))}
            </dl>
            <p className="ide-modal__text">
              TypeScript/JavaScript、JSON、CSS 与 HTML 使用 Monaco 本地 worker 提供实时诊断、补全、悬停与跳转定义；所有代码都在本机浏览器内处理，不会上传到外部语言服务。Python、Java、Go、Rust（以及已安装时的 TypeScript/JavaScript）可通过本机语言服务器（pyright-langserver/basedpyright-langserver/pylsp、jdtls、gopls、rust-analyzer、typescript-language-server）提供真实诊断、补全、悬停与转到定义；未安装时不会伪造结果，也不影响编辑与保存。语言服务器需在本机安装并位于 PATH，或通过对应的 MATRIX_STUDIO_LSP_*_COMMAND 环境变量指定。
            </p>
            <div className="ide-modal__actions">
              <button type="button" className="mt-btn mt-primary" onClick={() => setHelpOpen(false)}>
                <Check size={13} aria-hidden="true" />
                <span>知道了</span>
              </button>
            </div>
          </div>
        </div>
      ) : null}
    </div>
  )
}

function OtherEdits({ conversationId, current }: { conversationId: string; current: EditorBuffer | null }) {
  const store = useStudioStore()
  const { editorBuffers } = store
  const section = useStudio((state) => state.benchSection)
  const requested = typeof section === 'object' && section.locationId !== current?.workspace.locationId ? section : null
  const toast = useToolToast()
  const [open, setOpen] = useState(false)
  const [confirm, setConfirm] = useState<string | null>(null)
  useSyncExternalStore(editorBuffers.subscribe, () => editorBuffers.getDirtyCount(conversationId))
  const others = editorBuffers.unsaved(conversationId).filter((buffer) =>
    current !== buffer && (!requested || requested.locationId === buffer.workspace.locationId),
  )
  if (!others.length) return null
  const count = others.reduce((total, buffer) => total + buffer.dirtyCount, 0)
  const close = () => {
    if (requested) store.setBenchTab('editor')
    setOpen(false)
    setConfirm(null)
  }
  const copy = async (tab: OpenTab) => {
    if (await copyTextToClipboard(tab.content)) toast.success('已复制文件内容', tab.path)
    else toast.warn('复制失败', '请选中内容后手动复制。')
  }
  return (
    <>
      <button type="button" className="mt-scope-mode is-dirty" onClick={() => setOpen(true)}>
        另有 {count} 个未保存
      </button>
      {open || requested ? (
        <ModalDialog title="其他工作树中的未保存文件" onClose={close}
          subtitle="切回原项目和工作树可以继续编辑，也可以复制内容。">
          {others.map((buffer) => {
            const { workspace } = buffer
            return buffer.getState().tabs.filter(hasUnsavedChanges).map((tab) => {
              if (requested && tab.path !== requested.path) return null
              const key = workspace.locationId + ':' + tab.path
              const discard = () => {
                if (confirm !== key) {
                  setConfirm(key)
                  return
                }
                buffer.update(workspace.projectId, (state) => {
                  const tabs = state.tabs.filter((file) => file.path !== tab.path)
                  return { ...state, tabs, activePath: state.activePath === tab.path ? tabs[0]?.path ?? null : state.activePath }
                })
                buffer.releaseModels(new Set(buffer.getState().tabs.map((file) => file.path)))
                if (requested || count === 1) close()
                else setConfirm(null)
              }
              return (
                <section className="ide-recover" key={key}>
                  <strong>{checkoutLabel(workspace)}</strong>
                  <code>{tab.path}</code>
                  <textarea readOnly value={tab.content} aria-label={tab.path} rows={6} />
                  <div>
                    <button type="button" className="btn" onClick={() => void copy(tab)}>复制内容</button>
                    <button type="button" className="btn" disabled={tab.saving} onClick={discard}>
                      {confirm === key ? '确认丢弃这份修改' : '丢弃修改'}
                    </button>
                  </div>
                </section>
              )
            })
          })}
        </ModalDialog>
      ) : null}
    </>
  )
}

function ConversationEditor({ conversationId }: { conversationId: string }) {
  const { editorBuffers } = useStudioStore()
  const projection = useConversationProjection(conversationId)
  const projects = useToolProjects(projection)
  const [projectId, selectProject, mode] = useProjectSelection(projects, conversationId, 'editor')
  const visible = useStudio((state) => state.benchOpen && state.benchTab === 'editor' && state.page === 'conversation')
  const location = projection?.studio?.checkouts?.find((checkout) => checkout.projectId === projectId)
  const binding = projectId + ':' + (location?.locationId ?? projection?.conversation.spaceId ?? '')
  const [loaded, setLoaded] = useState<{ binding: string; buffer?: EditorBuffer; error?: string } | null>(null)
  const [retry, setRetry] = useState(0)
  const current = loaded?.binding === binding ? loaded : null
  const buffer = current?.buffer ?? null

  useEffect(() => {
    if (!projectId || !visible) return
    let cancelled = false
    void listWorkspaceTree(conversationId, projectId).then((tree) => {
      if (!cancelled) setLoaded({ binding, buffer: editorBuffers.open(conversationId, tree) })
    }).catch((error) => {
      if (!cancelled) setLoaded({ binding, error: workspaceErrorInfo(error).message })
    })
    return () => { cancelled = true }
  }, [binding, conversationId, editorBuffers, projectId, retry, visible])

  const picker = (
    <>
      {projects.length ? (
        <ProjectSelect projects={projects} value={projectId} onChange={selectProject} label="项目工作树" />
      ) : null}
      {projects.length > 1 ? <ProjectScopeMode {...mode} onFollow={() => selectProject('')} /> : null}
      {current || !projectId ? <OtherEdits conversationId={conversationId} current={buffer} /> : null}
    </>
  )
  if (buffer) {
    return <EditorPanel key={buffer.workspace.locationId} buffer={buffer} projectPicker={picker} visible={visible} />
  }
  return (
    <div className="mt ide" aria-label="代码编辑器">
      <div className="ide-bar"><div className="ide-bar__main ide-scope">{picker}</div></div>
      {!projectId ? (
        <div className="mt-empty" role="status">
          <span className="mt-empty__icon"><FileCode size={22} aria-hidden="true" /></span>
          <strong>当前会话没有可编辑的项目</strong>
          <span>先在会话中关联项目，再浏览和编辑文件。</span>
        </div>
      ) : current?.error ? (
        <Notice tone="error" action={<button className="mt-btn" type="button" onClick={() => setRetry((n) => n + 1)}>重试</button>}>
          {current.error}
        </Notice>
      ) : (
        <div className="mt-loading" role="status"><LoaderCircle size={14} className="mt-spin" />读取工作树…</div>
      )}
    </div>
  )
}

export default function EditorWorkbench({ conversationId }: { conversationId: string | null }) {
  if (!conversationId) {
    return <NoConversation detail="打开一个会话后即可在代码编辑器中浏览并保存项目工作树的文件。" />
  }
  return <ConversationEditor key={conversationId} conversationId={conversationId} />
}
