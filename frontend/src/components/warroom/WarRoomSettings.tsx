import {
  Activity, AlertTriangle, Bot, Check, Cpu, FolderGit2, Gauge, GitBranch, Languages, Layers,
  LockKeyhole, Moon, Network, RefreshCw, RotateCcw, Save, ScanLine, Server, ShieldCheck,
  SlidersHorizontal, Sun, Terminal, Workflow, X, Zap,
} from 'lucide-react'
import { useCallback, useEffect, useId, useRef, useState } from 'react'
import type { ReactNode } from 'react'
import { apiErrorMessage, getEngineConfigs, saveEngineConfig } from '../../api'
import { useDialog } from '../../hooks'
import { useLocale } from '../../LocaleContext'
import type {
  AutonomyLevel, DensityMode, EngineConfigInfo, Harness, HarnessConfig, HarnessMode,
  MotionMode, PlatformConfig, Project, ThemeMode,
} from '../../types'
import { formatTimestamp } from '../../utils'
import { engineStatus, engineStatusLabel } from '../../state/workspace'

type SettingsSection = 'engines' | 'autonomy' | 'workspace' | 'approvals' | 'interface' | 'projects' | 'about'

interface WarRoomSettingsProps {
  config: PlatformConfig
  projects: Project[]
  locale: 'zh' | 'en'
  theme: ThemeMode
  onClose: () => void
  onSaveConfig: (config: PlatformConfig) => Promise<boolean>
  onResetConfig: () => Promise<boolean>
  onProbe: (target: Harness | 'all') => Promise<boolean>
  onUpdateProject: (
    projectId: string,
    patch: Partial<Pick<Project, 'allowedHarnesses' | 'autoCrossReview' | 'worktreeRoot'>>,
  ) => Promise<void>
  onToggleTheme: () => void
  onToggleLocale: () => void
  onNotify: (title: string, detail?: string) => void
}

const HARNESS_SEQUENCE: Harness[] = ['DSH', 'OPENCODE', 'PI']
const HARNESS_MODES: HarnessMode[] = ['cli-stream', 'pty-supervisor', 'local-api']

function Toggle({ checked, onChange, label, detail }: {
  checked: boolean
  onChange: (value: boolean) => void
  label: string
  detail?: string
}) {
  return (
    <label className="wr-settings-toggle">
      <span className="wr-settings-toggle__copy">
        <strong>{label}</strong>
        {detail && <span>{detail}</span>}
      </span>
      <span className={`wr-switch ${checked ? 'is-on' : ''}`}>
        <input type="checkbox" role="switch" checked={checked} onChange={(event) => onChange(event.target.checked)} />
        <i />
      </span>
    </label>
  )
}

function SettingsRow({ label, hint, children }: { label: string; hint?: string; children: ReactNode }) {
  return (
    <div className="wr-settings-row">
      <div className="wr-settings-row__copy">
        <strong>{label}</strong>
        {hint && <span>{hint}</span>}
      </div>
      <div className="wr-settings-row__control">{children}</div>
    </div>
  )
}

export function WarRoomSettings({
  config, projects, locale, theme, onClose, onSaveConfig, onResetConfig, onProbe, onUpdateProject,
  onToggleTheme, onToggleLocale, onNotify,
}: WarRoomSettingsProps) {
  const { t } = useLocale()
  // The Vite development proxy only covers /api, not /mcp.
  const controlOrigin = window.location.port === '5173' ? 'http://127.0.0.1:4080' : window.location.origin
  const [section, setSection] = useState<SettingsSection>('engines')
  const [edits, setEdits] = useState<Partial<PlatformConfig>>({})
  const [engineEdits, setEngineEdits] = useState<Partial<Record<Harness, Partial<HarnessConfig>>>>({})
  const [applying, setApplying] = useState(false)
  const [confirm, setConfirm] = useState<'discard' | 'reset' | null>(null)
  const [message, setMessage] = useState('')
  const [selected, setSelected] = useState<Harness>('DSH')
  const [engineInfos, setEngineInfos] = useState<Partial<Record<Harness, EngineConfigInfo>>>({})
  const [engineLoading, setEngineLoading] = useState(false)
  const [engineError, setEngineError] = useState('')
  const [probing, setProbing] = useState<Harness | 'all' | null>(null)
  const [savingEngine, setSavingEngine] = useState(false)
  const [projectBusy, setProjectBusy] = useState<string | null>(null)
  const [query, setQuery] = useState('')
  const requestId = useRef(0)
  const cancelRef = useRef<HTMLButtonElement>(null)
  const titleId = useId()

  // Overlay only edited values. Probe status, latency and other live fields
  // should still refresh while there are unsaved changes in another section.
  const draft = {
    ...config,
    ...edits,
    harnesses: config.harnesses.map((item) => ({ ...item, ...engineEdits[item.harness] })),
  }
  const dirty = Boolean(Object.keys(edits).length || Object.keys(engineEdits).length)
  const ordered = HARNESS_SEQUENCE.flatMap((id) => draft.harnesses.filter((item) => item.harness === id))
  const engine = ordered.find((item) => item.harness === selected) ?? ordered[0]
  const engineBusy = engineLoading || probing !== null || savingEngine
  const requestClose = () => {
    if (applying) return
    if (confirm) setConfirm(null)
    else if (dirty) setConfirm('discard')
    else onClose()
  }
  const dialogRef = useDialog(true, requestClose)

  useEffect(() => {
    if (confirm) cancelRef.current?.focus()
  }, [confirm])

  const loadEngines = useCallback(async () => {
    const id = ++requestId.current
    setEngineLoading(true)
    setEngineError('')
    try {
      const list = await getEngineConfigs()
      if (id === requestId.current) setEngineInfos(Object.fromEntries(list.map((item) => [item.harness, item])))
    } catch (error) {
      if (id === requestId.current) setEngineError(apiErrorMessage(error, locale))
    } finally {
      if (id === requestId.current) setEngineLoading(false)
    }
  }, [locale])

  useEffect(() => {
    void loadEngines()
    return () => { requestId.current++ }
  }, [loadEngines])

  const patch = (next: Partial<PlatformConfig>) => {
    setEdits((current) => ({ ...current, ...next }))
    setMessage('')
  }
  const patchEngine = (next: Partial<HarnessConfig>) => {
    const key = engine.harness
    setEngineEdits((current) => ({ ...current, [key]: { ...current[key], ...next } }))
    setMessage('')
  }

  const applyConfig = async (reset = false) => {
    if (applying) return
    setApplying(true)
    setConfirm(null)
    setMessage('')
    try {
      const ok = reset ? await onResetConfig() : await onSaveConfig(draft)
      if (!ok) {
        setMessage(reset ? t('恢复默认失败', 'Reset failed') : t('保存失败，请重试', 'Save failed. Try again.'))
        return
      }
      setEdits({})
      setEngineEdits({})
      setMessage(reset ? t('已恢复默认值', 'Defaults restored') : t('配置已保存', 'Configuration saved'))
      if (reset) await loadEngines()
    } catch (error) {
      setMessage(apiErrorMessage(error, locale))
    } finally {
      setApplying(false)
    }
  }

  const probe = async (target: Harness | 'all') => {
    setProbing(target)
    setMessage('')
    try {
      const ok = await onProbe(target)
      setMessage(ok ? t('探测完成', 'Probe complete') : t('探测失败', 'Probe failed'))
      await loadEngines()
    } catch (error) {
      setEngineError(apiErrorMessage(error, locale))
    } finally {
      setProbing(null)
    }
  }

  const applyToEngine = async () => {
    const native = engineInfos[engine.harness]?.native
    const model = engine.defaultModel || native?.model
    if (!model) {
      setEngineError(t('请先探测引擎或选择模型。', 'Probe the engine or choose a model first.'))
      return
    }
    setSavingEngine(true)
    setEngineError('')
    try {
      const result = await saveEngineConfig(engine.harness, {
        provider: engine.provider || native?.provider || '',
        model,
        reasoningEffort: engine.reasoningEffort || native?.reasoningEffort || '',
      })
      setEngineInfos((current) => ({ ...current, [engine.harness]: result.engine }))
      const title = t(`${engine.harness} 已写入原生配置`, `${engine.harness} native config updated`)
      setMessage(title)
      onNotify(title, result.notes[0])
    } catch (error) {
      const detail = apiErrorMessage(error, locale)
      setEngineError(detail)
      onNotify(t('引擎配置写入失败', 'Engine write failed'), detail)
    } finally {
      setSavingEngine(false)
    }
  }

  const updateProject = async (projectId: string, changes: Parameters<typeof onUpdateProject>[1]) => {
    setProjectBusy(projectId)
    setMessage('')
    try {
      await onUpdateProject(projectId, changes)
    } catch (error) {
      setMessage(apiErrorMessage(error, locale))
    } finally {
      setProjectBusy(null)
    }
  }

  const toggleProjectHarness = (project: Project, harness: Harness) => {
    const has = project.allowedHarnesses.includes(harness)
    if (has && project.allowedHarnesses.length === 1) {
      setMessage(t('每个仓库至少保留一个引擎', 'Keep at least one engine per repository'))
      return
    }
    const allowedHarnesses = has ? project.allowedHarnesses.filter((item) => item !== harness)
      : HARNESS_SEQUENCE.filter((item) => item === harness || project.allowedHarnesses.includes(item))
    void updateProject(project.id, { allowedHarnesses })
  }

  const sections: { id: SettingsSection; label: string; icon: ReactNode; meta?: string }[] = [
    { id: 'engines', label: t('执行引擎', 'Engines'), icon: <Cpu size={16} />, meta: `${ordered.filter((item) => item.enabled).length}/${ordered.length}` },
    { id: 'projects', label: t('项目路由', 'Project routing'), icon: <GitBranch size={16} />, meta: String(projects.length) },
    { id: 'workspace', label: t('隔离工作区', 'Workspace'), icon: <FolderGit2 size={16} /> },
    { id: 'autonomy', label: t('自治与护栏', 'Autonomy'), icon: <ShieldCheck size={16} /> },
    { id: 'approvals', label: t('审批触发', 'Approvals'), icon: <LockKeyhole size={16} /> },
    { id: 'interface', label: t('界面与语言', 'Interface'), icon: <Languages size={16} /> },
    { id: 'about', label: t('本机运行', 'Local runtime'), icon: <Server size={16} /> },
  ]
  const changeSection = (id: SettingsSection) => {
    setSection(id)
    setConfirm(null)
    setMessage('')
  }
  const autonomyLevels: { value: AutonomyLevel; label: string; detail: string }[] = [
    { value: 'observe', label: t('每步确认', 'Observe'), detail: t('每个回合后暂停等待确认。', 'Pause after each turn.') },
    { value: 'approve-critical', label: t('仅关键点确认', 'Critical only'), detail: t('仅命中审批条件时暂停。', 'Pause on approval triggers.') },
    { value: 'autonomous-audited', label: t('全自动执行', 'Autonomous'), detail: t('完成后集中验收。', 'Review after completion.') },
  ]
  const approvalOptions: [keyof PlatformConfig['approvalTriggers'], string, string][] = [
    ['lockRelease', t('释放仓库写锁', 'Release writer lock'), t('运行需要其他智能体持有的仓库。', 'A run needs a repository held by another agent.')],
    ['contractChange', t('接口契约变化', 'Interface contract change'), t('校验和或负责人发生变更。', 'Checksum or owner changes.')],
    ['stagePromote', t('阶段推进', 'Stage promotion'), t('从分析进入实现，或从实现进入验证。', 'Analysis to implementation, or implementation to verification.')],
    ['externalPush', t('推送到远端', 'External push'), t('任何超出本机工作区的写操作。', 'Any write outside the local worktree.')],
  ]
  const term = query.trim().toLowerCase()
  const filtered = projects.filter((item) => !term || [item.name, item.nameEn, item.code, item.path].some((field) => field?.toLowerCase().includes(term)))
  const sectionLabel = sections.find((item) => item.id === section)?.label
  const closeLabel = t('关闭设置', 'Close settings')

  return (
    <dialog ref={dialogRef} className="new-mission mg-dialog" aria-modal="true" aria-labelledby={titleId}
      onKeyDown={(event) => event.stopPropagation()}>
      <button type="button" className="new-mission__backdrop" tabIndex={-1} aria-label={closeLabel} onClick={requestClose} />
      <section className="new-mission__panel mg-settings">
        <aside className="wr-settings-nav">
          <header className="wr-settings-nav__head">
            <SlidersHorizontal size={16} /><strong>{t('控制台设置', 'Settings')}</strong>
          </header>
          <nav className="wr-settings-nav__list" aria-label={t('设置分区', 'Settings sections')}>
            {sections.map((item) => (
              <button key={item.id} type="button" className={`wr-settings-nav__item ${section === item.id ? 'is-active' : ''}`}
                onClick={() => changeSection(item.id)} aria-current={section === item.id ? 'page' : undefined}>
                {item.icon}{item.label}
                {item.meta && <span className="wr-settings-nav__meta mono">{item.meta}</span>}
              </button>
            ))}
          </nav>
          <div className="mg-runtime-count">
            <span>{t('在线引擎', 'Online engines')} <strong>{ordered.filter((item) => engineStatus(item) === 'online').length}/{ordered.length}</strong></span>
            <span>{t('仓库写锁', 'Writer locks')} <strong>{projects.filter((item) => item.writerLock).length}</strong></span>
          </div>
        </aside>
        <div className="wr-settings-main">
          <header className="wr-settings-main__head">
            <h2 id={titleId}><span className="sr-only">{t('控制台设置', 'Settings')} · </span>{sectionLabel}</h2>
            <select className="input mg-mobile-section" aria-label={t('设置分区', 'Settings sections')} value={section}
              onChange={(event) => changeSection(event.target.value as SettingsSection)}>
              {sections.map((item) => <option key={item.id} value={item.id}>{item.label}</option>)}
            </select>
            <button type="button" className="icon-button" onClick={requestClose} disabled={applying} aria-label={closeLabel}><X size={17} /></button>
          </header>
          <div className="wr-settings-scroll" key={section} inert={applying || !!confirm}>
            {section === 'engines' && (
              <>
                <div className="mg-engine-tools">
                  <div className="mg-engines" role="group" aria-label={t('选择引擎', 'Choose engine')}>
                    {ordered.map((item) => (
                      <button type="button" key={item.harness} aria-pressed={item.harness === engine?.harness}
                        onClick={() => setSelected(item.harness)}>{item.harness}</button>
                    ))}
                  </div>
                  <button type="button" className="button button--ghost button--sm" disabled={engineBusy} onClick={() => void loadEngines()}>
                    <RefreshCw size={14} />{engineLoading ? t('读取中…', 'Reading…') : t('重新读取', 'Reload')}
                  </button>
                  <button type="button" className="button button--secondary button--sm" disabled={engineBusy} onClick={() => void probe('all')}>
                    <ScanLine size={14} />{probing === 'all' ? t('探测中…', 'Probing…') : t('探测全部', 'Probe all')}
                  </button>
                </div>
                <div className="slot-settings">
                  <span>{t('默认每个引擎最多并行 3 个回合。单仓写锁、审批和依赖仍生效。', 'Each engine defaults to three parallel turns. Locks, approvals and dependencies still apply.')}</span>
                  {ordered.some(item => item.enabled && item.maxConcurrency < 3) && <button type="button" className="button button--secondary button--sm" onClick={() => {
                    setEngineEdits(current => {
                      const next = { ...current }
                      for (const item of ordered) if (item.enabled && item.maxConcurrency < 3) next[item.harness] = { ...current[item.harness], maxConcurrency: 3 }
                      return next
                    })
                    setMessage(t('已在草稿中调至 3 路，保存后生效', 'Draft updated to 3 slots. Save to apply.'))
                  }}>{t('将低并发引擎调至 3 路', 'Raise lower limits to 3')}</button>}
                </div>
                {engineError && <div className="wr-settings-error" role="alert">
                  <AlertTriangle size={15} /><span>{engineError}</span>
                  <button type="button" className="text-button" onClick={() => void loadEngines()}>{t('重试', 'Retry')}</button>
                </div>}
                {engine ? (
                  <EngineEditor key={engine.harness} engine={engine} info={engineInfos[engine.harness]} loading={engineLoading}
                    busy={engineBusy} probing={probing === engine.harness || probing === 'all'} saving={savingEngine}
                    patch={patchEngine} onProbe={() => void probe(engine.harness)} onApply={() => void applyToEngine()} />
                ) : <div className="mg-empty">{t('没有已配置的引擎。', 'No engines configured.')}</div>}
              </>
            )}

            {section === 'autonomy' && (
              <>
                <div className="wr-settings-card">
                  <div className="wr-settings-card__head"><ShieldCheck size={16} /><strong>{t('自治级别', 'Autonomy level')}</strong></div>
                  <div className="wr-autonomy-grid">
                    {autonomyLevels.map(({ value, label, detail }) => (
                      <button key={value} type="button" className={`wr-autonomy-card ${draft.autonomyLevel === value ? 'is-active' : ''}`}
                        aria-pressed={draft.autonomyLevel === value} onClick={() => patch({ autonomyLevel: value })}>
                        <strong>{label} {draft.autonomyLevel === value && <Check size={13} />}</strong><span>{detail}</span>
                      </button>
                    ))}
                  </div>
                </div>
                <div className="wr-settings-card">
                  <div className="wr-settings-card__head"><Workflow size={16} /><strong>{t('协作护栏', 'Collaboration guardrails')}</strong></div>
                  <Toggle checked={draft.oneWriterPerRepo} onChange={(value) => patch({ oneWriterPerRepo: value })}
                    label={t('每个仓库仅允许一个写入者', 'One writer per repository')}
                    detail={t('避免多个智能体同时修改同一工作区。', 'Prevent concurrent writes to the same worktree.')} />
                  <Toggle checked={draft.requireCrossReview} onChange={(value) => patch({ requireCrossReview: value })}
                    label={t('自动交叉检查', 'Automatic cross-review')}
                    detail={t('由另一引擎检查接口与风险。', 'Another engine checks contracts and risks after implementation.')} />
                  <Toggle checked={draft.autoContextCapsule} onChange={(value) => patch({ autoContextCapsule: value })}
                    label={t('自动生成上下文胶囊', 'Auto context capsule')}
                    detail={t('交接时打包决策、改动和未决问题。', 'Package decisions, changes and open questions on handoff.')} />
                  <Toggle checked={draft.answerMode === 'engine'} onChange={(value) => patch({ answerMode: value ? 'engine' : 'local' })}
                    label={t('问答使用真实引擎', 'Use real engines for quick answers')}
                    detail={t('关闭后问答使用本地人设，不启动 CLI、不读代码；调研和开发不受影响。', 'When off, quick answers use a local persona without a CLI or code access. Research and build still use engines.')} />
                  <Toggle checked={draft.liveSimulation} onChange={(value) => patch({ liveSimulation: value })}
                    label={t('演习模式', 'Sandbox mode')} detail={t('不写入真实仓库。', 'No writes to real repositories.')} />
                </div>
              </>
            )}

            {section === 'workspace' && (
              <div className="wr-settings-card">
                <SettingsRow label={t('Worktree 根目录', 'Worktree root')} hint={t('留空使用默认数据目录。', 'Leave empty for the default data directory.')}>
                  <input className="input mono" aria-label={t('Worktree 根目录', 'Worktree root')} value={draft.worktreeRoot}
                    onChange={(event) => patch({ worktreeRoot: event.target.value })} placeholder="~/.relay-worktrees" />
                </SettingsRow>
                <SettingsRow label={t('分支模板', 'Branch template')} hint="{mission} / {project} / {task} / {runId}">
                  <input className="input mono" aria-label={t('分支模板', 'Branch template')} value={draft.branchTemplate}
                    onChange={(event) => patch({ branchTemplate: event.target.value })} />
                </SettingsRow>
                <div className="wr-settings-note"><GitBranch size={14} />
                  {t('每次运行使用独立的分支和工作区。分支模板适用于所有仓库。', 'Each run gets its own branch and worktree. The template applies to all repositories.')}
                </div>
              </div>
            )}

            {section === 'approvals' && (
              <div className="wr-settings-card">
                <div className="wr-settings-card__head"><LockKeyhole size={16} /><strong>{t('需要人工审批的操作', 'Require approval for')}</strong></div>
                {approvalOptions.map(([key, label, detail]) => (
                  <Toggle key={key} label={label} detail={detail} checked={draft.approvalTriggers[key]}
                    onChange={(value) => patch({ approvalTriggers: { ...draft.approvalTriggers, [key]: value } })} />
                ))}
              </div>
            )}

            {section === 'interface' && (
              <>
                <div className="wr-settings-card">
                  <div className="wr-settings-card__head"><Languages size={16} /><strong>{t('语言与主题', 'Language & theme')}</strong></div>
                  <SettingsRow label={t('界面语言', 'Language')} hint={t('立即切换', 'Applies immediately')}>
                    <div className="mg-tabs" role="group" aria-label={t('界面语言', 'Language')}>
                      <button type="button" aria-pressed={locale === 'zh'} onClick={() => locale !== 'zh' && onToggleLocale()}>中文</button>
                      <button type="button" aria-pressed={locale === 'en'} onClick={() => locale !== 'en' && onToggleLocale()}>English</button>
                    </div>
                  </SettingsRow>
                  <SettingsRow label={t('主题', 'Theme')} hint={t('立即切换', 'Applies immediately')}>
                    <div className="mg-tabs" role="group" aria-label={t('主题', 'Theme')}>
                      <button type="button" aria-pressed={theme === 'light'} onClick={() => theme !== 'light' && onToggleTheme()}><Sun size={14} />{t('浅色', 'Light')}</button>
                      <button type="button" aria-pressed={theme === 'dark'} onClick={() => theme !== 'dark' && onToggleTheme()}><Moon size={14} />{t('深色', 'Dark')}</button>
                    </div>
                  </SettingsRow>
                </div>
                <div className="wr-settings-card">
                  <div className="wr-settings-card__head"><Gauge size={16} /><strong>{t('信息密度与动效', 'Density & motion')}</strong></div>
                  <SettingsRow label={t('信息密度', 'Density')}>
                    <select className="input" aria-label={t('信息密度', 'Density')} value={draft.density} onChange={(event) => patch({ density: event.target.value as DensityMode })}>
                      <option value="compact">{t('紧凑', 'Compact')}</option><option value="comfortable">{t('舒适', 'Comfortable')}</option>
                    </select>
                  </SettingsRow>
                  <SettingsRow label={t('动效', 'Motion')}>
                    <select className="input" aria-label={t('动效', 'Motion')} value={draft.motionMode} onChange={(event) => patch({ motionMode: event.target.value as MotionMode })}>
                      <option value="full">{t('完整', 'Full')}</option><option value="reduced">{t('减少', 'Reduced')}</option>
                    </select>
                  </SettingsRow>
                </div>
              </>
            )}

            {section === 'projects' && (
              <div className="wr-settings-stack">
                <input type="search" className="input" aria-label={t('搜索仓库', 'Search repositories')} value={query}
                  onChange={(event) => setQuery(event.target.value)} placeholder={t('搜索名称、代码或路径', 'Search name, code or path')} />
                <span className="field-hint">{t('仓库路由更改会直接保存。', 'Repository routing changes are saved immediately.')}</span>
                {!filtered.length && <div className="mg-empty">{projects.length ? t('没有匹配的仓库。', 'No matching repositories.') : t('还没有注册仓库。', 'No repositories registered yet.')}</div>}
                {filtered.map((project) => (
                  <div className="wr-settings-card" key={project.id} aria-busy={projectBusy === project.id}>
                    <div className="wr-settings-card__head">
                      <span className="project-code" title={project.code}>{project.code}</span>
                      <strong>{locale === 'zh' ? project.name : project.nameEn || project.name}</strong>
                      <span className={`pill ${project.writerLock ? 'pill--warn' : 'pill--ok'}`}>
                        {project.writerLock ? t('写锁中', 'Locked') : t('空闲', 'Idle')}
                      </span>
                    </div>
                    <div className="wr-project-row"><span className="mono">{project.path}</span><span className="mono">{project.branch}</span></div>
                    <div className="wr-project-engines">
                      <span>{t('允许引擎', 'Allowed engines')}</span>
                      {HARNESS_SEQUENCE.map((harness) => {
                        const on = project.allowedHarnesses.includes(harness)
                        return (
                          <button key={harness} type="button" className={`wr-project-engine ${on ? 'is-on' : ''}`}
                            aria-pressed={on} disabled={projectBusy === project.id} onClick={() => toggleProjectHarness(project, harness)}>
                            {on ? <Check size={12} /> : <Cpu size={12} />}{harness}
                          </button>
                        )
                      })}
                      <button type="button" className={`wr-project-engine ${project.autoCrossReview ? 'is-on' : ''}`}
                        aria-pressed={project.autoCrossReview} disabled={projectBusy === project.id}
                        onClick={() => void updateProject(project.id, { autoCrossReview: !project.autoCrossReview })}>
                        <ShieldCheck size={12} />{t('交叉审查', 'Cross-review')}
                      </button>
                    </div>
                    <SettingsRow label={t('仓库 Worktree 根目录', 'Repository worktree root')}
                      hint={t('留空继承平台设置，失焦后保存。', 'Leave blank to inherit. Saved on blur.')}>
                      <input key={`${project.id}:${project.worktreeRoot}`} className="input mono" defaultValue={project.worktreeRoot}
                        aria-label={t(`${project.code} 工作区根目录`, `${project.code} worktree root`)} placeholder={draft.worktreeRoot}
                        onBlur={(event) => {
                          const value = event.target.value.trim()
                          if (value !== project.worktreeRoot) void updateProject(project.id, { worktreeRoot: value })
                        }} />
                    </SettingsRow>
                  </div>
                ))}
              </div>
            )}

            {section === 'about' && (
              <>
                <div className="wr-settings-card">
                  <div className="wr-settings-card__head"><Server size={16} /><strong>{t('本机控制平面', 'Local control plane')}</strong></div>
                  <div className="wr-about-grid">
                    <div><span>REST / SSE</span><strong className="mono">{controlOrigin}</strong></div>
                    <div><span>MCP</span><strong className="mono">{controlOrigin}/mcp</strong></div>
                    <div><span>{t('数据边界', 'Data boundary')}</span><strong>{t('默认仅本机回环地址', 'Loopback only by default')}</strong></div>
                    <div><span>{t('分享 / 多用户', 'Sharing / multi-user')}</span><strong>{t('关闭 · 单人工作台', 'Off · single-user workspace')}</strong></div>
                  </div>
                  <div className="wr-settings-note"><Network size={14} />
                    {t('MCP 和 REST 共用本机服务层。', 'MCP and REST share the local service layer.')}
                  </div>
                </div>
                <div className="wr-settings-card">
                  <div className="wr-settings-card__head"><Layers size={16} /><strong>{t('当前配置快照', 'Current snapshot')}</strong></div>
                  <div className="wr-about-stat-row">
                    <span><Bot size={14} />{ordered.length} {t('个引擎', 'engines')}</span>
                    <span><FolderGit2 size={14} />{projects.length} {t('个仓库', 'repos')}</span>
                    <span><Activity size={14} />{autonomyLevels.find((item) => item.value === draft.autonomyLevel)?.label}</span>
                    <span><LockKeyhole size={14} />{Object.values(draft.approvalTriggers).filter(Boolean).length} {t('个审批条件', 'triggers')}</span>
                  </div>
                </div>
              </>
            )}
          </div>

          <footer className="wr-settings-footer">
            {confirm ? (
              <div className="mg-confirm" role="alert">
                <span>{confirm === 'reset'
                  ? t('恢复平台默认配置？仓库和运行记录不受影响。', 'Reset platform settings? Repositories and runs are unaffected.')
                  : t('放弃未保存的平台修改？', 'Discard unsaved platform changes?')}</span>
                <button ref={cancelRef} type="button" className="button button--ghost" onClick={() => setConfirm(null)}>{t('取消', 'Cancel')}</button>
                <button type="button" className="button button--danger" onClick={() => confirm === 'reset' ? void applyConfig(true) : onClose()}>
                  {confirm === 'reset' ? t('确认恢复', 'Reset') : t('放弃修改', 'Discard')}
                </button>
              </div>
            ) : (
              <>
                <span role="status" className={dirty ? 'is-dirty' : ''}>
                  {message || (dirty ? t('有未保存的修改', 'Unsaved changes') : t('配置已同步', 'Configuration synced'))}
                </span>
                <div>
                  <button type="button" className="button button--ghost button--sm" disabled={applying} onClick={() => setConfirm('reset')}>
                    <RotateCcw size={14} />{t('恢复默认', 'Reset defaults')}
                  </button>
                  <button type="button" className="button button--primary" disabled={applying || !dirty} onClick={() => void applyConfig()}>
                    <Save size={14} />{applying ? t('处理中…', 'Applying…') : t('保存平台配置', 'Save config')}
                  </button>
                </div>
              </>
            )}
          </footer>
        </div>
      </section>
    </dialog>
  )
}

function EngineEditor({ engine, info, loading, busy, probing, saving, patch, onProbe, onApply }: {
  engine: HarnessConfig
  info?: EngineConfigInfo
  loading: boolean
  busy: boolean
  probing: boolean
  saving: boolean
  patch: (next: Partial<HarnessConfig>) => void
  onProbe: () => void
  onApply: () => void
}) {
  const { locale, t } = useLocale()
  const native = info?.native
  const providers = Array.from(new Set([...(info?.providers.map((provider) => provider.id) ?? []), engine.provider].filter(Boolean)))
  const provider = info?.providers.find((item) => item.id === engine.provider)
  const models = provider?.models ?? info?.providers.flatMap((item) => item.models) ?? []
  const modelMap = new Map(models.map((model) => [model.id, model]))
  const selectedModel = modelMap.get(engine.defaultModel)
  const reasoning = Array.from(new Set([...(selectedModel?.reasoning ?? []), ...(info?.reasoningOptions ?? []), engine.reasoningEffort].filter(Boolean)))
  const capabilityLabels: Record<keyof HarnessConfig['capabilities'], string> = {
    structuredEvents: t('结构化事件', 'Structured events'), midRunInput: t('中途输入', 'Mid-run input'),
    pause: t('暂停', 'Pause'), resume: t('继续', 'Resume'), approval: t('审批', 'Approval'), usage: t('用量', 'Usage'),
  }
  const limits: { key: 'maxConcurrency' | 'stallTimeoutSec' | 'heartbeatSec'; label: string; min: number; max?: number; step: number }[] = [
    { key: 'maxConcurrency', label: t('并发上限', 'Concurrency'), min: 1, max: 8, step: 1 },
    { key: 'stallTimeoutSec', label: t('停滞超时（秒）', 'Stall timeout (s)'), min: 60, step: 30 },
    { key: 'heartbeatSec', label: t('心跳（秒）', 'Heartbeat (s)'), min: 5, step: 5 },
  ]
  const status = engineStatus(engine)
  const pending = loading ? t('读取中…', 'Reading…') : '—'

  return (
    <article className="wr-engine-card">
      <header className="wr-engine-card__head">
        <div className="wr-engine-card__id">
          <span className={`wr-engine-card__led ${status === 'online' ? 'is-done' : status === 'degraded' ? 'is-warn' : ''}`} />
          <strong>{engine.harness}</strong><span>{engineStatusLabel(engine, locale)}</span>
          {engine.latencyMs > 0 && <span className="mono muted">{engine.latencyMs} ms</span>}
        </div>
        <div className="wr-engine-card__actions">
          <button type="button" className="button button--ghost button--sm" disabled={busy} onClick={onProbe}>
            <ScanLine size={13} />{probing ? t('探测中…', 'Probing…') : t('探测', 'Probe')}
          </button>
          <button type="button" className="button button--secondary button--sm" disabled={!native || busy}
            onClick={() => native && patch({ provider: native.provider || engine.provider, defaultModel: native.model || engine.defaultModel,
              reasoningEffort: native.reasoningEffort || engine.reasoningEffort })}>
            <RefreshCw size={13} />{t('读取原生值', 'Adopt native')}
          </button>
          <button type="button" className="button button--secondary button--sm" disabled={busy || !info?.supportsNativeWrite} onClick={onApply}>
            <Zap size={13} />{saving ? t('写入中…', 'Writing…') : t('应用到引擎', 'Apply to engine')}
          </button>
        </div>
      </header>
      <div className="wr-engine-card__native">
        <div className="wr-engine-field"><span>{t('原生配置', 'Native config')}</span>
          <strong className="mono">{native?.configPath || native?.configPaths[0] || (loading ? pending : t('未发现', 'Not found'))}</strong>
        </div>
        <div className="wr-engine-field"><span>{t('当前模型', 'Current model')}</span>
          <strong className="mono">{native ? [native.provider, native.model, native.reasoningEffort].filter(Boolean).join(' / ') || '—' : pending}</strong>
        </div>
        <div className="wr-engine-field"><span>{t('上次探测', 'Last probe')}</span>
          <strong>{engine.lastProbeAt ? formatTimestamp(engine.lastProbeAt, locale) : '—'}</strong>
        </div>
        <div className="wr-engine-field"><span>{t('应用到引擎', 'Apply to engine')}</span>
          <strong>{info?.supportsNativeWrite === false ? t('此引擎为只读', 'Read-only engine') : t('直接写入本机配置并备份', 'Writes the local config with a backup')}</strong>
        </div>
      </div>
      {!!native?.warnings.length && <div className="wr-engine-card__warnings">
        {native.warnings.map((warning) => <span key={warning}><AlertTriangle size={13} />{warning}</span>)}
      </div>}
      <div className="wr-engine-config-grid">
        <label className="wr-engine-field wr-engine-field--control">
          <span>{t('服务商', 'Provider')}</span>
          <select className="input mono" value={engine.provider} onChange={(event) => patch({ provider: event.target.value, defaultModel: '', reasoningEffort: '' })}>
            <option value="">{t('跟随原生配置', 'Follow native')}</option>
            {providers.map((option) => <option key={option} value={option}>{option}</option>)}
          </select>
        </label>
        <label className="wr-engine-field wr-engine-field--control">
          <span>{t('模型', 'Model')}</span>
          <select className="input mono" value={engine.defaultModel} onChange={(event) => {
            const model = modelMap.get(event.target.value)
            patch({ defaultModel: event.target.value, reasoningEffort: !model?.reasoning.length || model.reasoning.includes(engine.reasoningEffort) ? engine.reasoningEffort : '' })
          }}>
            <option value="">{t('跟随原生配置', 'Follow native')}</option>
            {engine.defaultModel && !selectedModel && <option value={engine.defaultModel}>{engine.defaultModel}</option>}
            {Array.from(modelMap.values()).map((model) => (
              <option key={model.id} value={model.id}>{model.name && model.name !== model.id ? `${model.id} · ${model.name}` : model.id}</option>
            ))}
          </select>
        </label>
        <label className="wr-engine-field wr-engine-field--control">
          <span>{t('推理强度', 'Reasoning')}</span>
          <select className="input mono" value={engine.reasoningEffort} disabled={info?.supportsNativeReasoning === false}
            onChange={(event) => patch({ reasoningEffort: event.target.value })}>
            <option value="">{t('默认', 'Default')}</option>
            {reasoning.map((option) => <option key={option} value={option}>{option}</option>)}
          </select>
        </label>
        <label className="wr-engine-field wr-engine-field--control">
          <span>{t('运行模式', 'Mode')}</span>
          <select className="input" value={engine.mode} onChange={(event) => patch({ mode: event.target.value as HarnessMode })}>
            {HARNESS_MODES.map((mode) => <option key={mode} value={mode}>{mode}</option>)}
          </select>
        </label>
      </div>
      <Toggle checked={engine.enabled} onChange={(enabled) => patch({ enabled })} label={t('启用此引擎', 'Enable this engine')}
        detail={t('关闭后不再派发新回合。', 'Disabling stops new turns from being dispatched.')} />
      <div className="wr-engine-advanced">
        <label className="wr-engine-field wr-engine-field--control">
          <span>{t('命令 / 端点', 'Command / endpoint')}</span>
          <input className="input mono" value={engine.endpoint} onChange={(event) => patch({ endpoint: event.target.value })} />
        </label>
        <div className="wr-engine-mini-grid">
          {limits.map(({ key, label, min, max, step }) => (
            <label key={key} className="wr-engine-field wr-engine-field--control">
              <span>{label}</span>
              <input className="input mono" type="number" min={min} max={max} step={step} value={engine[key]}
                onChange={(event) => patch({ [key]: Math.max(min, Math.min(max ?? Infinity, Number(event.target.value) || min)) })} />
            </label>
          ))}
        </div>
        <div className="wr-engine-caps" role="group" aria-label={t('引擎能力', 'Engine capabilities')}>
          {(Object.keys(capabilityLabels) as (keyof typeof capabilityLabels)[]).map((key) => {
            const on = engine.capabilities[key]
            return (
              <button type="button" key={key} className={`chip ${on ? 'is-on' : ''}`} aria-pressed={on}
                onClick={() => patch({ capabilities: { ...engine.capabilities, [key]: !on } })}>
                {on && <Check size={12} />}{capabilityLabels[key]}
              </button>
            )
          })}
        </div>
        <div className="wr-engine-notes">
          <Terminal size={13} /><span className="mono">{engine.resolvedCommand || engine.endpoint}</span>
          <em>{locale === 'zh' ? engine.notes : engine.notesEn || engine.notes}</em>
          {info?.notes.map((note) => <em key={note}>{note}</em>)}
        </div>
      </div>
    </article>
  )
}
