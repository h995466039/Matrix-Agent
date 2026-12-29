import {
  Fragment,
  useCallback,
  useEffect,
  useMemo,
  useState,
  type KeyboardEvent as ReactKeyboardEvent,
  type ReactNode,
} from 'react'
import {
  Bot,
  CheckCircle2,
  FileCode,
  Files,
  GitBranch,
  GitCompare,
  Globe,
  Info,
  ListTree,
  Maximize2,
  MessageCircle,
  Minimize2,
  PanelRightClose,
  Server,
  Sparkles,
  Terminal,
  type LucideIcon,
} from 'lucide-react'
import { useActiveProjection, useStudio, useStudioActions } from '../store'
import { isBenchTab, isDraftKey, type BenchTab } from '../types'
import { conversationTargetIdentity } from '../conversation/targetIdentity'
import {
  changeEvidenceForAttempt,
  deliveryFileRefs,
  evidenceTargets,
  sortedAttempts,
} from '../views/viewUtils'
import { clearTeamSelection, useTeamSelection } from '../views/teamSelection'
import { TeamNodeInspector } from '../views/TeamViews'
import BrowserWorkbench from '../tools/BrowserWorkbench'
import GitWorkbench from '../tools/GitWorkbench'
import SshWorkbench from '../tools/SshWorkbench'
import TerminalWorkbench from '../tools/TerminalWorkbench'
import { useFeatureFlag } from '../tools/shared'
import EditorWorkbench from '../ide/EditorWorkbench'
import ChecksTab from './ChecksTab'
import DetailsTab from './DetailsTab'
import DiffTab from './DiffTab'
import FileTab from './FileTab'
import TraceTab from './TraceTab'
import '../views/views.css'
import './bench.css'

type PrimaryTab = 'details' | 'diff' | 'file' | 'trace' | 'checks'
type ToolTab = 'editor' | 'terminal' | 'browser' | 'ssh' | 'git'

export interface TabDef<T extends string> {
  key: T
  label: string
  Icon: LucideIcon
}

const PRIMARY_TABS: Array<TabDef<PrimaryTab>> = [
  { key: 'details', label: '概览', Icon: Info },
  { key: 'diff', label: 'Diff', Icon: GitCompare },
  { key: 'file', label: '文件', Icon: Files },
  { key: 'trace', label: '轨迹', Icon: ListTree },
  { key: 'checks', label: '检查', Icon: CheckCircle2 },
]

const SUB_TABS: Array<TabDef<PrimaryTab>> = [
  { key: 'diff', label: 'Diff', Icon: GitCompare },
  { key: 'file', label: '文件', Icon: Files },
  { key: 'trace', label: '轨迹', Icon: ListTree },
  { key: 'checks', label: '检查', Icon: CheckCircle2 },
]

const DOCK_TABS: Array<TabDef<'details' | ToolTab>> = [
  { key: 'details', label: '详情', Icon: Info },
  { key: 'editor', label: '编辑器', Icon: FileCode },
  { key: 'terminal', label: '终端', Icon: Terminal },
  { key: 'browser', label: '浏览器', Icon: Globe },
  { key: 'ssh', label: 'SSH', Icon: Server },
  { key: 'git', label: 'Git', Icon: GitBranch },
]

const PRIMARY_KEYS: PrimaryTab[] = ['details', 'diff', 'file', 'trace', 'checks']
const DOCK_KEYS: Array<'details' | ToolTab> = [
  'details',
  'editor',
  'terminal',
  'browser',
  'ssh',
  'git',
]
const TOOL_KEYS: ToolTab[] = ['editor', 'terminal', 'browser', 'ssh', 'git']

function isPrimaryTab(tab: BenchTab): tab is PrimaryTab {
  return (PRIMARY_KEYS as string[]).includes(tab)
}

function isToolTab(tab: BenchTab): tab is ToolTab {
  return (TOOL_KEYS as string[]).includes(tab)
}

function focusTabById(id: string): void {
  const element = document.getElementById(id)
  if (!(element instanceof HTMLElement)) return
  element.focus({ preventScroll: true })
  element.scrollIntoView({ block: 'nearest', inline: 'nearest' })
}

function handleTabListKeyDown<T extends string>(
  event: ReactKeyboardEvent<HTMLElement>,
  keys: readonly T[],
  activeKey: T,
  disabledKeys: readonly T[],
  idPrefix: string,
): void {
  const { key } = event
  if (!['ArrowLeft', 'ArrowRight', 'ArrowUp', 'ArrowDown', 'Home', 'End'].includes(key)) return
  const enabled = keys.filter((entry) => !disabledKeys.includes(entry))
  if (enabled.length === 0) return
  event.preventDefault()
  let nextKey: T
  if (key === 'Home') {
    nextKey = enabled[0]
  } else if (key === 'End') {
    nextKey = enabled[enabled.length - 1]
  } else {
    const focusedId = event.target instanceof Element ? event.target.closest('[role=tab]')?.id : null
    const current = enabled.find((entry) => focusedId === idPrefix + entry) ?? activeKey
    const currentIndex = enabled.indexOf(current)
    const base = currentIndex < 0 ? 0 : currentIndex
    const delta = key === 'ArrowLeft' || key === 'ArrowUp' ? -1 : 1
    nextKey = enabled[(base + delta + enabled.length) % enabled.length]
  }
  focusTabById(`${idPrefix}${nextKey}`)
}

function ToolUnavailable({ label, feature }: { label: string; feature: string }) {
  return (
    <div className="bench-pane bench-details">
      <section className="bench-section">
        <header className="bench-section-head">
          <h3>
            <Info size={14} aria-hidden="true" />
            {label}不可用
          </h3>
          <span className="bench-tag bench-tag--warn">能力已关闭</span>
        </header>
        <p className="bench-note bench-muted">
          当前服务未开启{label}能力（capabilities.features.{feature}=false）。请刷新能力与配置，或由操作员在设置中启用后再试。
        </p>
      </section>
    </div>
  )
}

// A tab switch must not dispose Monaco's undo stack or close the running PTY.
function ToolPane({ active, children }: { active: boolean; children: ReactNode }) {
  const [visited, setVisited] = useState(active)
  useEffect(() => {
    if (active) setVisited(true)
  }, [active])
  if (!active && !visited) return null
  return <div hidden={!active} className="bench-tool-host">{children}</div>
}

interface WorkbenchPanelProps {
  expanded?: boolean
  onToggleExpanded?: () => void
}

export default function WorkbenchPanel({ expanded = false, onToggleExpanded }: WorkbenchPanelProps) {
  const actions = useStudioActions()
  const benchOpen = useStudio((state) => state.benchOpen)
  const benchTab = useStudio((state) => state.benchTab)
  const activeTab = useStudio((state) => state.activeTab)
  const activeView = useStudio((state) =>
    state.activeTab ? (state.views[state.activeTab] ?? 'chat') : 'chat',
  )
  const projection = useActiveProjection()
  const activeDraft = useStudio((state) =>
    state.activeTab && isDraftKey(state.activeTab) ? state.drafts[state.activeTab] ?? null : null,
  )
  const conversationId = activeTab && !isDraftKey(activeTab) ? activeTab : null
  const profileTargetKind = useMemo<'bot' | 'agent' | null>(() => {
    const identity = conversationTargetIdentity(null, projection)
    if (identity?.kind === 'bot' || identity?.kind === 'agent') return identity.kind
    const draftKind = activeDraft?.targetKey?.split(':')[0]
    if (draftKind === 'bot' || draftKind === 'agent') return draftKind
    return null
  }, [projection, activeDraft])
  const detailsLabel =
    profileTargetKind === 'bot'
      ? 'Bot 资料'
      : profileTargetKind === 'agent'
        ? 'Agent 资料'
        : '会话详情'
  const RailProfileIcon = profileTargetKind === 'bot' ? Bot : Sparkles
  const replayReadOnly = projection?.replay?.mode === 'replay'
  const selection = useTeamSelection()
  const terminalEnabled = useFeatureFlag('terminal')
  const browserEnabled = useFeatureFlag('browser')
  const sshEnabled = useFeatureFlag('ssh')

  const onChanged = useCallback(() => {
    if (conversationId) void actions.refreshProjection(conversationId)
  }, [actions, conversationId])

  const hasDiff = useMemo(() => {
    if (!projection) return false
    return sortedAttempts(projection.attempts).some((attempt) =>
      Boolean(changeEvidenceForAttempt(projection, attempt.id)),
    )
  }, [projection])

  const hasFiles = useMemo(() => {
    if (!projection) return false
    return evidenceTargets(projection).length > 0 || deliveryFileRefs(projection).length > 0
  }, [projection])

  /**
   * The prototype opens on Diff when a patch exists, falls back to File when
   * only snapshots exist, and otherwise lands on session details instead of an
   * empty Diff pane.
   */
  const effectiveTab: BenchTab = useMemo(() => {
    if (!isBenchTab(benchTab)) return 'details'
    if (benchTab === 'diff' && !hasDiff) {
      if (!projection) return 'details'
      return hasFiles ? 'file' : 'details'
    }
    return benchTab
  }, [benchTab, hasDiff, hasFiles, projection])

  const group: 'primary' | 'tool' = isPrimaryTab(effectiveTab) ? 'primary' : 'tool'
  const inTeamSurface = activeView === 'team' || activeView === 'swarm'
  const showInspector = Boolean(
    group === 'primary' &&
      selection &&
      projection &&
      conversationId &&
      selection.conversationId === conversationId &&
      inTeamSurface,
  )

  useEffect(() => {
    if (!selection) return
    if (
      !conversationId ||
      selection.conversationId !== conversationId ||
      !inTeamSurface ||
      group !== 'primary'
    ) {
      clearTeamSelection()
    }
  }, [selection, conversationId, inTeamSurface, group])

  const goTab = useCallback(
    (tab: BenchTab) => {
      clearTeamSelection()
      actions.setBenchTab(tab)
    },
    [actions],
  )

  const onSubTab = useCallback(
    (tab: PrimaryTab) => {
      if (tab === 'diff' && !hasDiff) return
      goTab(tab)
    },
    [goTab, hasDiff],
  )

  const bodyTab = showInspector ? 'inspector' : effectiveTab
  const expandLabel = expanded ? '还原工作台' : '展开工作台'
  const dockActiveKey: 'details' | ToolTab = group === 'primary' ? 'details' : (effectiveTab as ToolTab)
  const subActiveKey: PrimaryTab = group === 'primary' ? (effectiveTab as PrimaryTab) : 'details'
  const blockedSubKeys: PrimaryTab[] = hasDiff ? [] : ['diff']
  const panelLabelId = showInspector
    ? 'bench-dock-tab-details'
    : group === 'primary'
      ? `bench-subtab-${effectiveTab}`
      : `bench-dock-tab-${benchTab}`
  const renderTab = () => {
    if (showInspector && selection) {
      return (
        <TeamNodeInspector
          nodeKey={selection.nodeKey}
          projection={projection as NonNullable<typeof projection>}
          onClose={() => clearTeamSelection()}
          onOpenTab={(tab) => {
            clearTeamSelection()
            actions.setBenchTab(tab)
          }}
        />
      )
    }
    if (effectiveTab === 'details') {
      return <DetailsTab projection={projection} conversationId={conversationId} onChanged={onChanged} />
    }
    if (effectiveTab === 'diff') {
      return <DiffTab projection={projection} conversationId={conversationId} onChanged={onChanged} />
    }
    if (effectiveTab === 'file') {
      return <FileTab projection={projection} conversationId={conversationId} onChanged={onChanged} />
    }
    if (effectiveTab === 'trace') {
      return <TraceTab projection={projection} conversationId={conversationId} onChanged={onChanged} />
    }
    if (effectiveTab === 'checks') {
      return <ChecksTab projection={projection} conversationId={conversationId} onChanged={onChanged} />
    }
    if (replayReadOnly) {
      return (
        <div className="bench-pane bench-details">
          <section className="bench-section">
            <header className="bench-section-head">
              <h3>
                <Info size={14} />
                历史回放 · 只读
              </h3>
              <span className="bench-muted">写操作已停用</span>
            </header>
            <p className="bench-note bench-muted">
              历史回放只展示该快照的只读证据；编辑器、终端、浏览器、SSH 与 Git 写操作在回放期间已停用。返回实时后可继续使用。
            </p>
          </section>
        </div>
      )
    }
    if (effectiveTab === 'editor') return null
    if (effectiveTab === 'terminal') {
      return terminalEnabled ? null : <ToolUnavailable label="终端" feature="terminal" />
    }
    if (effectiveTab === 'browser') {
      if (!browserEnabled) return <ToolUnavailable label="浏览器" feature="browser" />
      return (
        <div className="bench-tool-host">
          <BrowserWorkbench conversationId={conversationId} />
        </div>
      )
    }
    if (effectiveTab === 'ssh') {
      if (!sshEnabled) return <ToolUnavailable label="SSH" feature="ssh" />
      return (
        <div className="bench-tool-host">
          <SshWorkbench />
        </div>
      )
    }
    return (
      <div className="bench-tool-host">
        <GitWorkbench conversationId={conversationId} />
      </div>
    )
  }

  return (
    <>
      <aside id="hBench" aria-label="工作台" hidden={!benchOpen}>
        <div className="studio-dock bench-dock">
          <div
            className="bench-dock-tabs"
            role="tablist"
            aria-label="工作台标签"
            aria-orientation="horizontal"
            onKeyDown={(event) =>
              handleTabListKeyDown(event, DOCK_KEYS, dockActiveKey, [], 'bench-dock-tab-')
            }
          >
            {DOCK_TABS.map(({ key, label, Icon }) => {
              const active = key === 'details' ? group === 'primary' : benchTab === key
              return (
                <button
                  key={key}
                  id={`bench-dock-tab-${key}`}
                  type="button"
                  role="tab"
                  data-bench-tab={key}
                  aria-selected={active}
                  aria-pressed={active}
                  aria-controls="bench-panel-body"
                  tabIndex={dockActiveKey === key ? 0 : -1}
                  aria-label={label}
                  title={label}
                  className="bench-dock-tab"
                  onClick={() => goTab(key)}
                >
                  <Icon size={15} aria-hidden="true" />
                  <span>{label}</span>
                </button>
              )
            })}
          </div>
          {onToggleExpanded ? (
            <button
              type="button"
              className="icon bench-expand"
              onClick={onToggleExpanded}
              title={expandLabel}
              aria-label={expandLabel}
              aria-pressed={expanded}
            >
              {expanded ? <Minimize2 size={15} aria-hidden="true" /> : <Maximize2 size={15} aria-hidden="true" />}
            </button>
          ) : null}
          <button
            type="button"
            className="icon bench-close"
            onClick={() => actions.toggleBench(false)}
            title="收起工作台"
            aria-label="收起工作台"
          >
            <PanelRightClose size={16} aria-hidden="true" />
          </button>
        </div>

        {!showInspector ? (
          <div
            className="bench-tabs bench-subtabs"
            role="tablist"
            aria-label="详情标签"
            onKeyDown={(event) =>
              handleTabListKeyDown(
                event,
                PRIMARY_KEYS,
                subActiveKey,
                blockedSubKeys,
                'bench-subtab-',
              )
            }
          >
            <button
              id="bench-subtab-details"
              type="button"
              role="tab"
              aria-selected={group === 'primary' && effectiveTab === 'details'}
              aria-pressed={group === 'primary' && effectiveTab === 'details'}
              aria-controls="bench-panel-body"
              tabIndex={subActiveKey === 'details' ? 0 : -1}
              data-bench-overview="true"
              title="会话概览"
              onClick={() => goTab('details')}
            >
              <Info size={14} aria-hidden="true" />
              <span>概览</span>
            </button>
            {SUB_TABS.map(({ key, label, Icon }) => {
              const active = group === 'primary' && effectiveTab === key
              const blocked = key === 'diff' && !hasDiff
              return (
                <button
                  key={key}
                  id={`bench-subtab-${key}`}
                  type="button"
                  role="tab"
                  data-bench-tab={key}
                  aria-selected={active}
                  aria-pressed={active}
                  aria-controls="bench-panel-body"
                  aria-disabled={blocked ? 'true' : undefined}
                  tabIndex={subActiveKey === key ? 0 : -1}
                  className={blocked ? 'is-blocked' : undefined}
                  title={blocked ? '尚无改动' : label}
                  onClick={() => onSubTab(key)}
                  onKeyDown={(event) => {
                    if (blocked && (event.key === 'Enter' || event.key === ' ')) {
                      event.preventDefault()
                      event.stopPropagation()
                    }
                  }}
                >
                  <Icon size={14} aria-hidden="true" />
                  <span>{label}</span>
                </button>
              )
            })}
          </div>
        ) : null}

        <div className="upper bench-stage">
          <div
            id="bench-panel-body"
            role="tabpanel"
            aria-labelledby={panelLabelId}
            className={`bench-body${group === 'tool' ? ' bench-body--tool' : ''}`}
            data-bench-body={showInspector ? 'inspector' : effectiveTab}
          >
            {!replayReadOnly ? (
              <ToolPane key={`editor:${conversationId}`} active={effectiveTab === 'editor'}>
                <EditorWorkbench conversationId={conversationId} />
              </ToolPane>
            ) : null}
            {!replayReadOnly && terminalEnabled ? (
              <ToolPane key={`terminal:${conversationId}`} active={effectiveTab === 'terminal'}>
                <TerminalWorkbench conversationId={conversationId} />
              </ToolPane>
            ) : null}
            <Fragment key={`page:${bodyTab}:${conversationId}`}>{renderTab()}</Fragment>
          </div>
        </div>
      </aside>

      <aside id="benchRail" className="rail" aria-label="工作台快捷栏" hidden={benchOpen}>
        {!projection || !conversationId ? (
          <button
            type="button"
            className="icon"
            data-rail-tab="details"
            title={detailsLabel}
            aria-label={detailsLabel}
            onClick={() => goTab('details')}
          >
            {profileTargetKind ? (
              <RailProfileIcon size={17} aria-hidden="true" />
            ) : (
              <MessageCircle size={17} aria-hidden="true" />
            )}
          </button>
        ) : (
          PRIMARY_TABS.map(({ key, label, Icon }) => {
            const tabLabel = key === 'details' ? detailsLabel : label
            const TabIcon = key === 'details' && profileTargetKind ? RailProfileIcon : Icon
            return (
              <button
                key={key}
                type="button"
                className="icon"
                data-rail-tab={key}
                aria-pressed={group === 'primary' && effectiveTab === key}
                title={tabLabel}
                aria-label={tabLabel}
                onClick={() => goTab(key)}
              >
                <TabIcon size={17} aria-hidden="true" />
              </button>
            )
          })
        )}
        <hr />
        {DOCK_TABS.filter((tab): tab is TabDef<ToolTab> => isToolTab(tab.key as BenchTab)).map(
          ({ key, label, Icon }) => (
            <button
              key={key}
              type="button"
              className="icon"
              data-rail-tab={key}
              aria-pressed={benchTab === key}
              title={label}
              aria-label={label}
              onClick={() => goTab(key)}
            >
              <Icon size={17} aria-hidden="true" />
            </button>
          ),
        )}
      </aside>
    </>
  )
}
