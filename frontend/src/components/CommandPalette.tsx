import { ArrowUpRight, Plus, Search, X } from 'lucide-react'
import { useEffect, useId, useRef, useState } from 'react'
import type { KeyboardEvent } from 'react'
import type { Route, Run, RunState } from '../types'
import { useDialog } from '../hooks'
import { useLocale } from '../LocaleContext'

interface CommandPaletteProps {
  open: boolean
  runs: Run[]
  selectedRunId: string | null
  onClose: () => void
  onNavigate: (route: Route) => void
  onNewMission: () => void
  onOpenRun: (runId: string) => void
}

type CommandGroup = 'actions' | 'navigation' | 'runs'

interface PaletteCommand {
  id: string
  label: string
  hint: string
  group: CommandGroup
  keywords: string
  run: () => void
}

const commandGroupOrder: CommandGroup[] = ['actions', 'navigation', 'runs']

const activeRunStates = new Set<RunState>([
  'running',
  'waiting',
  'blocked',
  'paused',
  'queued',
])

export function CommandPalette({
  open,
  runs,
  selectedRunId,
  onClose,
  onNavigate,
  onNewMission,
  onOpenRun,
}: CommandPaletteProps) {
  const { locale, copy, t } = useLocale()
  const dialogRef = useDialog(open, onClose)
  const titleId = useId()
  const listBaseId = useId()
  const inputRef = useRef<HTMLInputElement>(null)
  const [query, setQuery] = useState('')
  const [activeIndex, setActiveIndex] = useState(0)

  useEffect(() => {
    if (!open) return
    setQuery('')
    setActiveIndex(0)
    const frame = window.requestAnimationFrame(() => inputRef.current?.focus())
    return () => window.cancelAnimationFrame(frame)
  }, [open])

  useEffect(() => {
    setActiveIndex(0)
  }, [query])

  const selectedRun = selectedRunId
    ? runs.find((run) => run.id === selectedRunId)
    : undefined
  const activeRuns = runs.filter((run) => activeRunStates.has(run.state))

  const routeCommands: Array<{
    route: Route
    hint: string
    keywords: string
  }> = [
    {
      route: 'overview',
      hint: t('多 Agent 看板、实时态势与人工待办', 'Agent kanban, live telemetry, and human actions'),
      keywords: 'home dashboard mission live agents 总览 指挥台 看板',
    },
    {
      route: 'agents',
      hint: t('可复用 Agent 人设、引擎与模型档案', 'Reusable agent personas, engines, and model profiles'),
      keywords: 'agent persona profile prompt harness model 智能体 档案 人设',
    },
    {
      route: 'missions',
      hint: t('跨仓目标、依赖与门禁', 'Cross-project goals, dependencies, and gates'),
      keywords: 'mission goals dependencies gates 任务 依赖',
    },
    {
      route: 'runs',
      hint: t('检索并筛选全部执行节点', 'Search and filter every execution lane'),
      keywords: 'run execution harness filter 运行 节点',
    },
    {
      route: 'artifacts',
      hint: t('审阅补丁、报告与上下文胶囊', 'Inspect patches, reports, and context capsules'),
      keywords: 'artifact patch log capsule 产物 补丁',
    },
    {
      route: 'approvals',
      hint: t('处理待决的高风险操作', 'Pending high-risk operator decisions'),
      keywords: 'approval policy risk decide 审批 风险',
    },
    {
      route: 'projects',
      hint: t('仓库登记、写锁与工作区策略', 'Repository registry, writer locks, and policies'),
      keywords: 'project repository branch worktree policy 仓库 写锁',
    },
    {
      route: 'settings',
      hint: t('引擎路由、自治护栏与界面偏好', 'Harness routing, guardrails, and interface preferences'),
      keywords: 'settings harness autonomy language density motion 配置 引擎',
    },
  ]

  const commands: PaletteCommand[] = [
    {
      id: 'action-new-mission',
      label: copy.actions.newMission,
      hint: t('打开任务简报表单', 'Open the mission brief form'),
      group: 'actions',
      keywords: 'new add create mission brief 新建 创建 任务',
      run: onNewMission,
    },
    ...routeCommands.map((command) => ({
      id: `route-${command.route}`,
      label: t(
        `前往${copy.nav.routes[command.route]}`,
        `Go to ${copy.nav.routes[command.route]}`,
      ),
      hint: command.hint,
      group: 'navigation' as const,
      keywords: `${command.keywords} ${copy.nav.routes[command.route]}`,
      run: () => onNavigate(command.route),
    })),
  ]

  if (selectedRun) {
    const selectedTask = locale === 'zh' ? selectedRun.task : selectedRun.taskEn
    commands.push({
      id: `run-selected-${selectedRun.id}`,
      label: t(
        `打开 ${selectedRun.id} · ${selectedRun.task}`,
        `Open ${selectedRun.id} · ${selectedRun.taskEn}`,
      ),
      hint: `${selectedRun.projectCode} · ${copy.states.run[selectedRun.state]}`,
      group: 'runs',
      keywords: `${selectedRun.id} ${selectedRun.projectName} ${selectedRun.missionName} ${selectedRun.missionNameEn} ${selectedTask} ${selectedRun.lastEvent} ${selectedRun.lastEventEn}`,
      run: () => onOpenRun(selectedRun.id),
    })
  }

  activeRuns
    .filter((run) => run.id !== selectedRun?.id)
    .forEach((run) => {
      commands.push({
        id: `run-active-${run.id}`,
        label: t(
          `打开 ${run.id} · ${run.task}`,
          `Open ${run.id} · ${run.taskEn}`,
        ),
        hint: `${run.projectCode} · ${copy.states.run[run.state]} · ${run.harness}`,
        group: 'runs',
        keywords: `${run.id} ${run.projectName} ${run.missionName} ${run.missionNameEn} ${run.task} ${run.taskEn} ${run.lastEvent} ${run.lastEventEn} ${run.harness}`,
        run: () => onOpenRun(run.id),
      })
    })

  const normalizedQuery = query.trim().toLowerCase()
  const filteredCommands = commands.filter((command) => {
    if (!normalizedQuery) return true
    return `${command.label} ${command.hint} ${command.group} ${command.keywords}`
      .toLowerCase()
      .includes(normalizedQuery)
  })
  const groupedCommands = commandGroupOrder
    .map((group) => ({
      group,
      commands: filteredCommands.filter((command) => command.group === group),
    }))
    .filter((entry) => entry.commands.length > 0)
  const flatCommands = groupedCommands.flatMap((entry) => entry.commands)
  const boundedIndex =
    flatCommands.length === 0 ? 0 : Math.min(activeIndex, flatCommands.length - 1)
  const activeCommand = flatCommands[boundedIndex]
  const activeOptionId = activeCommand
    ? `${listBaseId}-option-${activeCommand.id}`
    : undefined

  useEffect(() => {
    if (!open || !activeOptionId) return
    document.getElementById(activeOptionId)?.scrollIntoView({ block: 'nearest' })
  }, [activeOptionId, open])

  const executeCommand = (command: PaletteCommand) => {
    onClose()
    command.run()
  }

  const handleInputKeyDown = (event: KeyboardEvent<HTMLInputElement>) => {
    if (event.key === 'ArrowDown') {
      if (flatCommands.length === 0) return
      event.preventDefault()
      setActiveIndex((boundedIndex + 1) % flatCommands.length)
      return
    }

    if (event.key === 'ArrowUp') {
      if (flatCommands.length === 0) return
      event.preventDefault()
      setActiveIndex(
        (boundedIndex - 1 + flatCommands.length) % flatCommands.length,
      )
      return
    }

    if (event.key === 'Enter') {
      if (!activeCommand) return
      event.preventDefault()
      executeCommand(activeCommand)
    }
  }

  return (
    <dialog
      ref={dialogRef}
      className="command-palette"
      aria-labelledby={titleId}
      aria-modal="true"
    >
      <button
        type="button"
        className="command-palette__backdrop"
        onClick={onClose}
        aria-label={copy.dialogs.commandPalette.closeAria}
        tabIndex={-1}
      />

      <section className="command-palette__panel">
        <header className="command-palette__header">
          <div>
            <span className="mono-label">{t('命令控制面', 'Command surface')}</span>
            <h2 id={titleId}>{copy.dialogs.commandPalette.title}</h2>
          </div>
          <button
            type="button"
            className="icon-button"
            onClick={onClose}
            aria-label={copy.dialogs.commandPalette.closeAria}
          >
            <X size={17} aria-hidden="true" />
          </button>
        </header>

        <label className="command-palette__search" htmlFor={`${listBaseId}-input`}>
          <span className="sr-only">{copy.dialogs.commandPalette.title}</span>
          <Search size={17} aria-hidden="true" />
          <input
            ref={inputRef}
            id={`${listBaseId}-input`}
            type="search"
            role="combobox"
            aria-autocomplete="list"
            aria-expanded="true"
            aria-controls={`${listBaseId}-list`}
            aria-activedescendant={activeOptionId}
            value={query}
            onChange={(event) => setQuery(event.target.value)}
            onKeyDown={handleInputKeyDown}
            placeholder={copy.dialogs.commandPalette.searchPlaceholder}
            autoComplete="off"
          />
          <span className="command-palette__count" aria-live="polite">
            {t(
              `${flatCommands.length} 个结果`,
              `${flatCommands.length} ${
                flatCommands.length === 1 ? 'result' : 'results'
              }`,
            )}
          </span>
        </label>

        <div
          className="command-palette__results"
          id={`${listBaseId}-list`}
          role="listbox"
          aria-label={copy.dialogs.commandPalette.commandsAria}
        >
          {groupedCommands.length === 0 ? (
            <div className="command-palette__empty">
              <span className="mono-label">{copy.dialogs.commandPalette.noResults}</span>
              <p>
                {t(
                  '尝试输入页面名称、运行节点编号、仓库代号或“新建任务”。',
                  'Try a route, a run ID, a project, or “new mission”.',
                )}
              </p>
            </div>
          ) : (
            groupedCommands.map((group) => {
              const groupLabelId = `${listBaseId}-group-${group.group}`

              return (
                <div
                  className="command-palette__group"
                  role="group"
                  aria-labelledby={groupLabelId}
                  key={group.group}
                >
                  <p className="command-palette__group-label" id={groupLabelId}>
                    {copy.dialogs.commandPalette.groups[group.group]}
                  </p>
                  {group.commands.map((command) => {
                    const optionId = `${listBaseId}-option-${command.id}`
                    const index = flatCommands.findIndex(
                      (candidate) => candidate.id === command.id,
                    )
                    const isActive = command.id === activeCommand?.id

                    return (
                      <div
                        id={optionId}
                        role="option"
                        aria-selected={isActive}
                        className={`command-palette__option ${
                          isActive ? 'is-active' : ''
                        }`}
                        key={command.id}
                        onMouseEnter={() => setActiveIndex(index)}
                        onClick={() => executeCommand(command)}
                      >
                        <span className="command-palette__option-mark" aria-hidden="true">
                          {command.group === 'actions' ? (
                            <Plus size={14} />
                          ) : command.group === 'navigation' ? (
                            <span>→</span>
                          ) : (
                            <ArrowUpRight size={14} />
                          )}
                        </span>
                        <span className="command-palette__option-copy">
                          <strong>{command.label}</strong>
                          <span>{command.hint}</span>
                        </span>
                        {isActive ? (
                          <kbd className="command-palette__enter">Enter</kbd>
                        ) : null}
                      </div>
                    )
                  })}
                </div>
              )
            })
          )}
        </div>

        <footer className="command-palette__footer">
          <span>
            <kbd>↑</kbd>
            <kbd>↓</kbd> {t('移动', 'move')}
          </span>
          <span>
            <kbd>Enter</kbd> {t('打开', 'open')}
          </span>
          <span>
            <kbd>Esc</kbd> {t('关闭', 'close')}
          </span>
          <span className="sr-only">
            {copy.dialogs.commandPalette.shortcutHint}
          </span>
        </footer>
      </section>
    </dialog>
  )
}
