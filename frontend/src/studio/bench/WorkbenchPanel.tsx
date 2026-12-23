import { useCallback } from 'react'
import {
  CheckCircle2,
  Files,
  GitBranch,
  GitCompare,
  Globe,
  Info,
  ListTree,
  PanelRightClose,
  Terminal,
  type LucideIcon,
} from 'lucide-react'
import { useActiveProjection, useStudio, useStudioActions } from '../store'
import { isDraftKey, type BenchTab } from '../types'
import BrowserWorkbench from '../tools/BrowserWorkbench'
import GitWorkbench from '../tools/GitWorkbench'
import TerminalWorkbench from '../tools/TerminalWorkbench'
import ChecksTab from './ChecksTab'
import DetailsTab from './DetailsTab'
import DiffTab from './DiffTab'
import FileTab from './FileTab'
import TraceTab from './TraceTab'
import '../views/views.css'
import './bench.css'

interface BenchTabDef {
  key: BenchTab
  label: string
  Icon: LucideIcon
}

const BENCH_TABS: BenchTabDef[] = [
  { key: 'details', label: '详情', Icon: Info },
  { key: 'diff', label: 'Diff', Icon: GitCompare },
  { key: 'file', label: '文件', Icon: Files },
  { key: 'trace', label: '轨迹', Icon: ListTree },
  { key: 'checks', label: '检查', Icon: CheckCircle2 },
  { key: 'terminal', label: '终端', Icon: Terminal },
  { key: 'browser', label: '浏览器', Icon: Globe },
  { key: 'git', label: 'Git', Icon: GitBranch },
]

const RAIL_PRIMARY: BenchTabDef[] = BENCH_TABS.filter((tab) =>
  ['details', 'diff', 'file', 'trace', 'checks'].includes(tab.key),
)

const RAIL_TOOLS: BenchTabDef[] = BENCH_TABS.filter((tab) =>
  ['terminal', 'browser', 'git'].includes(tab.key),
)

export default function WorkbenchPanel() {
  const actions = useStudioActions()
  const benchOpen = useStudio((state) => state.benchOpen)
  const benchTab = useStudio((state) => state.benchTab)
  const activeTab = useStudio((state) => state.activeTab)
  const projection = useActiveProjection()
  const conversationId = activeTab && !isDraftKey(activeTab) ? activeTab : null

  const onChanged = useCallback(() => {
    if (conversationId) void actions.refreshProjection(conversationId)
  }, [actions, conversationId])

  const isToolTab = benchTab === 'terminal' || benchTab === 'browser' || benchTab === 'git'

  return (
    <>
      <aside id="hBench" aria-label="工作台" hidden={!benchOpen}>
        <div className="studio-dock bench-dock">
          <div className="bench-dock-tabs" role="tablist" aria-label="工作台标签">
            {BENCH_TABS.map(({ key, label, Icon }) => (
              <button
                key={key}
                type="button"
                role="tab"
                data-bench-tab={key}
                className={
                  key === 'terminal' || key === 'browser' || key === 'git' ? 'bench-tab--tool' : undefined
                }
                aria-selected={benchTab === key}
                aria-pressed={benchTab === key}
                title={label}
                onClick={() => actions.setBenchTab(key)}
              >
                <Icon size={15} />
                <span>{label}</span>
              </button>
            ))}
          </div>
          <button
            type="button"
            className="icon bench-close"
            onClick={() => actions.toggleBench(false)}
            title="收起工作台"
            aria-label="收起工作台"
          >
            <PanelRightClose size={16} />
          </button>
        </div>

        <div
          className={`bench-body${isToolTab ? ' bench-body--tool' : ''}`}
          data-bench-body={benchTab}
        >
          {benchTab === 'details' ? (
            <DetailsTab projection={projection} conversationId={conversationId} onChanged={onChanged} />
          ) : null}
          {benchTab === 'diff' ? (
            <DiffTab projection={projection} conversationId={conversationId} onChanged={onChanged} />
          ) : null}
          {benchTab === 'file' ? (
            <FileTab projection={projection} conversationId={conversationId} onChanged={onChanged} />
          ) : null}
          {benchTab === 'trace' ? (
            <TraceTab projection={projection} conversationId={conversationId} onChanged={onChanged} />
          ) : null}
          {benchTab === 'checks' ? (
            <ChecksTab projection={projection} conversationId={conversationId} onChanged={onChanged} />
          ) : null}
          {benchTab === 'terminal' ? (
            <div className="bench-tool-host">
              <TerminalWorkbench conversationId={conversationId} />
            </div>
          ) : null}
          {benchTab === 'browser' ? (
            <div className="bench-tool-host">
              <BrowserWorkbench conversationId={conversationId} />
            </div>
          ) : null}
          {benchTab === 'git' ? (
            <div className="bench-tool-host">
              <GitWorkbench conversationId={conversationId} />
            </div>
          ) : null}
        </div>
      </aside>

      <aside id="benchRail" className="rail" aria-label="工作台快捷栏" hidden={benchOpen}>
        {RAIL_PRIMARY.map(({ key, label, Icon }) => (
          <button
            key={key}
            type="button"
            className="icon"
            data-rail-tab={key}
            aria-pressed={benchTab === key}
            title={label}
            aria-label={label}
            onClick={() => actions.setBenchTab(key)}
          >
            <Icon size={17} />
          </button>
        ))}
        <hr />
        {RAIL_TOOLS.map(({ key, label, Icon }) => (
          <button
            key={key}
            type="button"
            className="icon"
            data-rail-tab={key}
            aria-pressed={benchTab === key}
            title={label}
            aria-label={label}
            onClick={() => actions.setBenchTab(key)}
          >
            <Icon size={17} />
          </button>
        ))}
      </aside>
    </>
  )
}
