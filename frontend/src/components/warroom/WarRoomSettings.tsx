import {
  Activity,
  AlertTriangle,
  Bot,
  Check,
  ChevronRight,
  Cpu,
  FolderGit2,
  Gauge,
  GitBranch,
  Globe2,
  HardDrive,
  Languages,
  Layers,
  LockKeyhole,
  Moon,
  Network,
  RefreshCw,
  RotateCcw,
  Save,
  ScanLine,
  Server,
  ShieldCheck,
  SlidersHorizontal,
  Sparkles,
  Sun,
  Terminal,
  Trash2,
  Workflow,
  X,
  Zap,
} from 'lucide-react'
import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import type { ReactNode } from 'react'
import {
  apiErrorMessage,
  getEngineConfigs,
  saveEngineConfig,
} from '../../api'
import { useLocale } from '../../LocaleContext'
import type {
  AutonomyLevel,
  DensityMode,
  EngineConfigInfo,
  Harness,
  HarnessConfig,
  HarnessMode,
  MotionMode,
  PlatformConfig,
  Project,
  ThemeMode,
} from '../../types'
import { formatTimestamp, harnessOrder } from '../../utils'

type SettingsSection =
  | 'engines'
  | 'autonomy'
  | 'workspace'
  | 'approvals'
  | 'interface'
  | 'projects'
  | 'about'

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
const AUTONOMY_LEVELS: AutonomyLevel[] = ['observe', 'approve-critical', 'autonomous-audited']
const CAPABILITY_KEYS: Array<keyof HarnessConfig['capabilities']> = [
  'structuredEvents',
  'midRunInput',
  'pause',
  'resume',
  'approval',
  'usage',
]

function harnessStatusTone(status: HarnessConfig['status']): string {
  if (status === 'online') return 'done'
  if (status === 'degraded') return 'warn'
  return 'idle'
}

function Toggle({
  checked,
  onChange,
  label,
  detail,
}: {
  checked: boolean
  onChange: (value: boolean) => void
  label: string
  detail?: string
}) {
  return (
    <label className="wr-settings-toggle">
      <span className="wr-settings-toggle__copy">
        <strong>{label}</strong>
        {detail ? <span>{detail}</span> : null}
      </span>
      <span className={`wr-switch ${checked ? 'is-on' : ''}`}>
        <input
          type="checkbox"
          checked={checked}
          onChange={(event) => onChange(event.target.checked)}
        />
        <i />
      </span>
    </label>
  )
}

function SettingsRow({
  label,
  hint,
  children,
}: {
  label: string
  hint?: string
  children: ReactNode
}) {
  return (
    <div className="wr-settings-row">
      <div className="wr-settings-row__copy">
        <strong>{label}</strong>
        {hint ? <span>{hint}</span> : null}
      </div>
      <div className="wr-settings-row__control">{children}</div>
    </div>
  )
}

export function WarRoomSettings({
  config,
  projects,
  locale,
  theme,
  onClose,
  onSaveConfig,
  onResetConfig,
  onProbe,
  onUpdateProject,
  onToggleTheme,
  onToggleLocale,
  onNotify,
}: WarRoomSettingsProps) {
  const { t } = useLocale()
  // The Vite dev server proxies /api but not /mcp; keep the MCP endpoint on
  // the backend origin while the UI is served from 5173.
  const controlOrigin =
    window.location.port === '5173'
      ? 'http://127.0.0.1:4080'
      : window.location.origin
  const controlHost = controlOrigin.replace(/^https?:\/\//, '')
  const [section, setSection] = useState<SettingsSection>('engines')
  const [draft, setDraft] = useState<PlatformConfig>(config)
  const [dirty, setDirty] = useState(false)
  const [saved, setSaved] = useState(false)
  const [engineInfos, setEngineInfos] = useState<Partial<Record<Harness, EngineConfigInfo>>>({})
  const [engineLoading, setEngineLoading] = useState(false)
  const [engineError, setEngineError] = useState<string | null>(null)
  const [probing, setProbing] = useState<Harness | 'all' | null>(null)
  const [savingEngine, setSavingEngine] = useState<Harness | null>(null)
  const [applying, setApplying] = useState(false)
  const savedTimer = useRef<number | null>(null)

  const dirtyRef = useRef(dirty)
  useEffect(() => {
    dirtyRef.current = dirty
  }, [dirty])

  useEffect(() => {
    if (dirtyRef.current) return
    setDraft(config)
  }, [config])

  const loadEngines = useCallback(async () => {
    setEngineLoading(true)
    setEngineError(null)
    try {
      const list = await getEngineConfigs()
      setEngineInfos(
        Object.fromEntries(list.map((engine) => [engine.harness, engine])) as Partial<
          Record<Harness, EngineConfigInfo>
        >,
      )
    } catch (error) {
      setEngineError(apiErrorMessage(error, locale))
    } finally {
      setEngineLoading(false)
    }
  }, [locale])

  useEffect(() => {
    void loadEngines()
  }, [loadEngines])

  useEffect(
    () => () => {
      if (savedTimer.current !== null) window.clearTimeout(savedTimer.current)
    },
    [],
  )

  const patch = (next: Partial<PlatformConfig>) => {
    setDraft((current) => ({ ...current, ...next }))
    setDirty(true)
    setSaved(false)
  }

  const patchHarness = (
    harness: Harness,
    updater: (item: HarnessConfig) => HarnessConfig,
  ) => {
    setDraft((current) => ({
      ...current,
      harnesses: current.harnesses.map((item) =>
        item.harness === harness ? updater(item) : item,
      ),
    }))
    setDirty(true)
    setSaved(false)
  }

  const orderedHarnesses = useMemo(
    () =>
      [...draft.harnesses].sort(
        (left, right) => harnessOrder(left.harness) - harnessOrder(right.harness),
      ),
    [draft.harnesses],
  )

  const enabledCount = draft.harnesses.filter((item) => item.enabled).length
  const onlineCount = draft.harnesses.filter((item) => item.status === 'online').length
  const lockedCount = projects.filter((project) => project.writerLock).length

  const handleSave = async () => {
    setApplying(true)
    try {
      const ok = await onSaveConfig(draft)
      if (!ok) return
      setDirty(false)
      setSaved(true)
      if (savedTimer.current !== null) window.clearTimeout(savedTimer.current)
      savedTimer.current = window.setTimeout(() => setSaved(false), 2200)
    } finally {
      setApplying(false)
    }
  }

  const handleReset = async () => {
    const ok = await onResetConfig()
    if (!ok) return
    setDirty(false)
    onNotify(t('配置已恢复默认值', 'Configuration reset'))
    await loadEngines()
  }

  const handleProbe = async (target: Harness | 'all') => {
    setProbing(target)
    try {
      await onProbe(target)
      await loadEngines()
    } finally {
      setProbing(null)
    }
  }

  const adoptNative = (harness: Harness) => {
    const info = engineInfos[harness]
    if (!info) return
    patchHarness(harness, (item) => ({
      ...item,
      provider: info.native.provider || item.provider,
      defaultModel: info.native.model || item.defaultModel,
      reasoningEffort: info.native.reasoningEffort || item.reasoningEffort,
    }))
  }

  const applyToEngine = async (harness: Harness) => {
    const item = draft.harnesses.find((candidate) => candidate.harness === harness)
    if (!item) return
    const info = engineInfos[harness]
    const provider = item.provider || info?.native.provider || ''
    const model = item.defaultModel || info?.native.model || ''
    const reasoningEffort = item.reasoningEffort || info?.native.reasoningEffort || ''
    if (!model) {
      onNotify(t('还没有可写入的模型', 'No model to apply'), t('先探测引擎或选择一个模型。', 'Probe the engine or pick a model first.'))
      return
    }
    setSavingEngine(harness)
    setEngineError(null)
    try {
      const result = await saveEngineConfig(harness, {
        provider,
        model,
        reasoningEffort,
      })
      setEngineInfos((current) => ({ ...current, [harness]: result.engine }))
      onNotify(
        t(`${harness} 已写入原生配置`, `${harness} applied to native config`),
        result.notes[0],
      )
    } catch (error) {
      const message = apiErrorMessage(error, locale)
      setEngineError(message)
      onNotify(t('引擎配置写入失败', 'Engine write failed'), message)
    } finally {
      setSavingEngine(null)
    }
  }

  const toggleProjectHarness = (project: Project, harness: Harness) => {
    const has = project.allowedHarnesses.includes(harness)
    if (has && project.allowedHarnesses.length === 1) {
      onNotify(t('每个仓库至少保留一个引擎', 'Keep at least one engine per repository'))
      return
    }
    const next = has
      ? project.allowedHarnesses.filter((candidate) => candidate !== harness)
      : [...project.allowedHarnesses, harness].sort(
          (left, right) => harnessOrder(left) - harnessOrder(right),
        )
    void onUpdateProject(project.id, { allowedHarnesses: next })
  }

  const sections: Array<{
    id: SettingsSection
    label: string
    en: string
    icon: ReactNode
    meta?: string
  }> = [
    {
      id: 'engines',
      label: '执行引擎',
      en: 'Engines',
      icon: <Cpu size={15} />,
      meta: `${enabledCount}/${draft.harnesses.length}`,
    },
    {
      id: 'autonomy',
      label: '自治与护栏',
      en: 'Autonomy',
      icon: <ShieldCheck size={15} />,
    },
    {
      id: 'workspace',
      label: '隔离工作区',
      en: 'Workspace',
      icon: <FolderGit2 size={15} />,
    },
    {
      id: 'approvals',
      label: '审批触发',
      en: 'Approvals',
      icon: <LockKeyhole size={15} />,
    },
    {
      id: 'interface',
      label: '界面与语言',
      en: 'Interface',
      icon: <Languages size={15} />,
    },
    {
      id: 'projects',
      label: '项目路由',
      en: 'Project routing',
      icon: <GitBranch size={15} />,
      meta: `${projects.length}`,
    },
    {
      id: 'about',
      label: '本机运行',
      en: 'Local runtime',
      icon: <Server size={15} />,
    },
  ]

  return (
    <div className="wr-modal-backdrop" onClick={onClose}>
      <section
        className="wr-settings-modal"
        role="dialog"
        aria-modal="true"
        onClick={(event) => event.stopPropagation()}
      >
        <aside className="wr-settings-nav">
          <header className="wr-settings-nav__head">
            <div className="wr-settings-nav__brand">
              <span className="wr-settings-nav__mark">
                <SlidersHorizontal size={17} />
              </span>
              <div>
                <strong>{t('控制台设置', 'Control settings')}</strong>
                <span>{t('单机 · 本地优先', 'Single user · local first')}</span>
              </div>
            </div>
            <button
              type="button"
              className="wr-icon-btn wr-icon-btn--sm"
              onClick={onClose}
              aria-label={t('关闭设置', 'Close settings')}
            >
              <X size={15} />
            </button>
          </header>

          <div className="wr-settings-nav__status">
            <span><i className="wr-dot wr-dot--done" />{onlineCount}/{draft.harnesses.length} {t('在线', 'online')}</span>
            <span><i className="wr-dot wr-dot--warn" />{lockedCount} {t('写锁', 'locks')}</span>
          </div>

          <nav className="wr-settings-nav__list" aria-label={t('设置分区', 'Settings sections')}>
            {sections.map((item, index) => (
              <button
                key={item.id}
                type="button"
                className={`wr-settings-nav__item ${section === item.id ? 'is-active' : ''}`}
                onClick={() => setSection(item.id)}
              >
                <span className="wr-settings-nav__icon">{item.icon}</span>
                <span className="wr-settings-nav__copy">
                  <strong>{locale === 'zh' ? item.label : item.en}</strong>
                  <em>0{index + 1}</em>
                </span>
                {item.meta ? <span className="wr-settings-nav__meta mono">{item.meta}</span> : null}
                <ChevronRight size={12} />
              </button>
            ))}
          </nav>

          <div className="wr-settings-nav__footer">
            <button
              type="button"
              className="button button--ghost button--sm"
              onClick={() => void loadEngines()}
              disabled={engineLoading}
            >
              <RefreshCw size={13} className={engineLoading ? 'spin' : ''} />
              {t('重新读取引擎配置', 'Reload engine config')}
            </button>
            <button
              type="button"
              className="button button--ghost button--sm"
              onClick={() => void handleReset()}
              disabled={applying}
            >
              <RotateCcw size={13} />
              {t('恢复默认', 'Reset defaults')}
            </button>
            <button
              type="button"
              className="button button--primary"
              onClick={() => void handleSave()}
              disabled={applying || !dirty}
            >
              {applying ? <RefreshCw size={14} className="spin" /> : saved ? <Check size={14} /> : <Save size={14} />}
              {saved ? t('已保存', 'Saved') : t('保存平台配置', 'Save config')}
            </button>
          </div>
        </aside>

        <div className="wr-settings-main">
          <header className="wr-settings-main__head">
            <div>
              <span className="mono-label">
                {t('本机控制平面', 'Local control plane')} · {sections.find((item) => item.id === section)?.en}
              </span>
              <h2>
                {section === 'engines'
                  ? t('执行引擎与模型识别', 'Execution engines & model discovery')
                  : section === 'autonomy'
                    ? t('自治级别与协作护栏', 'Autonomy & collaboration guardrails')
                    : section === 'workspace'
                      ? t('Worktree 与分支隔离', 'Worktree & branch isolation')
                      : section === 'approvals'
                        ? t('人工审批触发条件', 'Human approval triggers')
                        : section === 'interface'
                          ? t('界面、语言与动效', 'Interface, language & motion')
                          : section === 'projects'
                            ? t('项目引擎路由', 'Project engine routing')
                            : t('本机运行与 MCP 控制面', 'Local runtime & MCP control plane')}
              </h2>
              <p>
                {section === 'engines'
                  ? t(
                      '读取 PI / DSH / OpenCode 的原生配置和可用模型；应用后会写入本机配置文件（带备份）。',
                      'Read the native PI / DSH / OpenCode config and available models. Apply writes the local config file with a backup.',
                    )
                  : section === 'autonomy'
                    ? t(
                        '这些开关决定 agent 能自己走多远，以及什么时候必须停下来问你。',
                        'These switches decide how far agents can proceed before they must stop and ask you.',
                      )
                    : section === 'workspace'
                      ? t(
                          '每个运行都在独立 worktree 中执行；分支模板会影响所有仓库。',
                          'Every run executes in an isolated worktree; the branch template applies to all repositories.',
                        )
                      : section === 'approvals'
                        ? t(
                            '只有打开的条件会进入人工审批；其余交给协调员和规则判断。',
                            'Only enabled conditions enter human approval; the rest go through coordinator rules.',
                          )
                        : section === 'interface'
                          ? t('偏好保存在本机浏览器，不涉及分享或多人权限。', 'Preferences stay in this browser. There is no sharing or multi-user mode.')
                          : section === 'projects'
                            ? t('为每个仓库指定允许拉起的引擎、交叉审查和默认 Agent。', 'Choose allowed engines, cross-review and default agents per repository.')
                            : t('查看本地服务、MCP 控制面和数据边界。', 'Inspect the local service, MCP control plane and data boundaries.')}
              </p>
            </div>
            <div className="wr-settings-main__meta">
              <span className="pill pill--cyan">
                <Globe2 size={11} />
                {controlHost}
              </span>
              <span className="pill">
                <HardDrive size={11} />
                {t('本机数据库', 'Local DB')}
              </span>
            </div>
          </header>

          <div className="wr-settings-scroll">
            {engineError ? (
              <div className="wr-settings-error" role="alert">
                <AlertTriangle size={14} />
                <span>{engineError}</span>
                <button type="button" className="text-button" onClick={() => void loadEngines()}>
                  {t('重试', 'Retry')}
                </button>
              </div>
            ) : null}

            {section === 'engines' ? (
              <>
                <div className="wr-settings-summary">
                  <div>
                    <span>{t('启用引擎', 'Enabled')}</span>
                    <strong>{enabledCount}/{draft.harnesses.length}</strong>
                  </div>
                  <div>
                    <span>{t('在线', 'Online')}</span>
                    <strong>{onlineCount}</strong>
                  </div>
                  <div>
                    <span>{t('仓库写锁', 'Writer locks')}</span>
                    <strong>{lockedCount}</strong>
                  </div>
                  <button
                    type="button"
                    className="button button--secondary button--sm"
                    disabled={probing !== null}
                    onClick={() => void handleProbe('all')}
                  >
                    <ScanLine size={13} className={probing === 'all' ? 'spin' : ''} />
                    {t('探测全部', 'Probe all')}
                  </button>
                </div>

                {orderedHarnesses.map((harness) => {
                  const info = engineInfos[harness.harness]
                  const native = info?.native
                  const providerOptions = Array.from(
                    new Set([
                      ...(info?.providers.map((provider) => provider.id) ?? []),
                      ...(harness.provider ? [harness.provider] : []),
                    ]),
                  )
                  const provider = info?.providers.find(
                    (candidate) => candidate.id === harness.provider,
                  )
                  const models = provider?.models ?? info?.providers.flatMap((item) => item.models) ?? []
                  const selectedModel = models.find((model) => model.id === harness.defaultModel)
                  const reasoning = Array.from(
                    new Set([
                      ...(selectedModel?.reasoning ?? []),
                      ...(info?.reasoningOptions ?? []),
                      ...(harness.reasoningEffort ? [harness.reasoningEffort] : []),
                    ]),
                  )
                  const isProbing = probing === 'all' || probing === harness.harness
                  return (
                    <article className="wr-engine-card" key={harness.harness}>
                      <header className="wr-engine-card__head">
                        <div className="wr-engine-card__id">
                          <span className={`wr-engine-card__led is-${harnessStatusTone(harness.status)}`} />
                          <strong className="mono">{harness.harness}</strong>
                          <span className="pill">{harness.mode}</span>
                          {harness.enabled ? null : (
                            <span className="pill pill--warn">{t('未启用', 'Disabled')}</span>
                          )}
                          {harness.latencyMs > 0 ? (
                            <span className="mono muted" style={{ fontSize: 11 }}>
                              {harness.latencyMs}ms
                            </span>
                          ) : null}
                        </div>
                        <div className="wr-engine-card__actions">
                          <button
                            type="button"
                            className="button button--ghost button--sm"
                            disabled={isProbing}
                            onClick={() => void handleProbe(harness.harness)}
                          >
                            <ScanLine size={12} className={isProbing ? 'spin' : ''} />
                            {t('探测', 'Probe')}
                          </button>
                          <button
                            type="button"
                            className="button button--secondary button--sm"
                            disabled={!native || Boolean(savingEngine) || info?.supportsNativeWrite === false}
                            onClick={() => adoptNative(harness.harness)}
                          >
                            <RefreshCw size={12} />
                            {t('读取原生值', 'Adopt native')}
                          </button>
                          <button
                            type="button"
                            className="button button--primary button--sm"
                            disabled={
                              savingEngine === harness.harness ||
                              !info ||
                              info.supportsNativeWrite === false
                            }
                            onClick={() => void applyToEngine(harness.harness)}
                          >
                            {savingEngine === harness.harness ? (
                              <RefreshCw size={12} className="spin" />
                            ) : (
                              <Zap size={12} />
                            )}
                            {t('应用到引擎', 'Apply to engine')}
                          </button>
                        </div>
                      </header>

                      <div className="wr-engine-card__native">
                        <div className="wr-engine-field">
                          <span>{t('原生配置', 'Native config')}</span>
                          <strong
                            className="mono"
                            title={
                              native?.configPath ||
                              native?.configPaths[0] ||
                              (engineLoading ? t('读取中…', 'Reading…') : t('未发现', 'Not found'))
                            }
                          >
                            {native?.configPath ||
                              native?.configPaths[0] ||
                              (engineLoading ? t('读取中…', 'Reading…') : t('未发现', 'Not found'))}
                          </strong>
                        </div>
                        <div className="wr-engine-field">
                          <span>{t('当前模型', 'Current model')}</span>
                          <strong className="mono">
                            {native
                              ? `${native.provider || '—'} / ${native.model || '—'}${
                                  native.reasoningEffort ? ` · ${native.reasoningEffort}` : ''
                                }`
                              : engineLoading
                                ? t('读取中…', 'Reading…')
                                : '— / —'}
                          </strong>
                        </div>
                        <div className="wr-engine-field">
                          <span>{t('上次探测', 'Last probe')}</span>
                          <strong>{harness.lastProbeAt ? formatTimestamp(harness.lastProbeAt, locale) : '—'}</strong>
                        </div>
                        <div className="wr-engine-field">
                          <span>{t('并发上限', 'Concurrency')}</span>
                          <strong className="mono">{harness.maxConcurrency}</strong>
                        </div>
                      </div>

                      {native?.warnings.length ? (
                        <div className="wr-engine-card__warnings">
                          {native.warnings.map((warning) => (
                            <span key={warning}><AlertTriangle size={11} />{warning}</span>
                          ))}
                        </div>
                      ) : null}

                      <div className="wr-engine-config-grid">
                        <label className="wr-engine-field wr-engine-field--control">
                          <span>Provider</span>
                          <select
                            className="input mono"
                            value={harness.provider}
                            onChange={(event) =>
                              patchHarness(harness.harness, (item) => ({
                                ...item,
                                provider: event.target.value,
                                defaultModel: '',
                                reasoningEffort: '',
                              }))
                            }
                          >
                            <option value="">{t('跟随原生配置', 'Follow native')}</option>
                            {providerOptions.map((option) => (
                              <option key={option} value={option}>{option}</option>
                            ))}
                          </select>
                        </label>
                        <label className="wr-engine-field wr-engine-field--control">
                          <span>Model</span>
                          <select
                            className="input mono"
                            value={harness.defaultModel}
                            onChange={(event) => {
                              const model = models.find((candidate) => candidate.id === event.target.value)
                              patchHarness(harness.harness, (item) => ({
                                ...item,
                                defaultModel: event.target.value,
                                reasoningEffort:
                                  item.reasoningEffort &&
                                  (!model?.reasoning.length ||
                                    model.reasoning.includes(item.reasoningEffort))
                                    ? item.reasoningEffort
                                    : '',
                              }))
                            }}
                          >
                            <option value="">{t('跟随原生配置', 'Follow native')}</option>
                            {models.map((model) => (
                              <option key={model.id} value={model.id}>
                                {model.name && model.name !== model.id
                                  ? `${model.id} — ${model.name}`
                                  : model.id}
                              </option>
                            ))}
                          </select>
                        </label>
                        <label className="wr-engine-field wr-engine-field--control">
                          <span>Reasoning</span>
                          <select
                            className="input mono"
                            value={harness.reasoningEffort}
                            onChange={(event) =>
                              patchHarness(harness.harness, (item) => ({
                                ...item,
                                reasoningEffort: event.target.value,
                              }))
                            }
                            disabled={info?.supportsNativeReasoning === false}
                          >
                            <option value="">{t('默认', 'Default')}</option>
                            {reasoning.map((option) => (
                              <option key={option} value={option}>{option}</option>
                            ))}
                          </select>
                        </label>
                        <label className="wr-engine-field wr-engine-field--control">
                          <span>{t('运行模式', 'Mode')}</span>
                          <select
                            className="input"
                            value={harness.mode}
                            onChange={(event) =>
                              patchHarness(harness.harness, (item) => ({
                                ...item,
                                mode: event.target.value as HarnessMode,
                              }))
                            }
                          >
                            {HARNESS_MODES.map((mode) => (
                              <option key={mode} value={mode}>{mode}</option>
                            ))}
                          </select>
                        </label>
                      </div>

                      <div className="wr-engine-advanced">
                        <label
                          className="wr-engine-field wr-engine-field--control"
                          style={{ gridColumn: '1 / -1' }}
                        >
                          <span>{t('命令 / 端点', 'Command / endpoint')}</span>
                          <input
                            className="input mono"
                            value={harness.endpoint}
                            onChange={(event) =>
                              patchHarness(harness.harness, (item) => ({
                                ...item,
                                endpoint: event.target.value,
                              }))
                            }
                          />
                        </label>
                        <Toggle
                          checked={harness.enabled}
                          onChange={(value) =>
                            patchHarness(harness.harness, (item) => ({ ...item, enabled: value }))
                          }
                          label={t('启用此引擎', 'Enable this engine')}
                          detail={t('关闭后不会派发新回合', 'No new turns will be dispatched')}
                        />
                        <div className="wr-engine-mini-grid">
                          <label className="wr-engine-field wr-engine-field--control">
                            <span>{t('并发', 'Concurrency')}</span>
                            <input
                              className="input mono"
                              type="number"
                              min={1}
                              max={8}
                              value={harness.maxConcurrency}
                              onChange={(event) =>
                                patchHarness(harness.harness, (item) => ({
                                  ...item,
                                  maxConcurrency: Math.max(1, Math.min(8, Number(event.target.value) || 1)),
                                }))
                              }
                            />
                          </label>
                          <label className="wr-engine-field wr-engine-field--control">
                            <span>{t('停滞超时', 'Stall timeout')}</span>
                            <input
                              className="input mono"
                              type="number"
                              min={60}
                              step={30}
                              value={harness.stallTimeoutSec}
                              onChange={(event) =>
                                patchHarness(harness.harness, (item) => ({
                                  ...item,
                                  stallTimeoutSec: Math.max(60, Number(event.target.value) || 60),
                                }))
                              }
                            />
                          </label>
                          <label className="wr-engine-field wr-engine-field--control">
                            <span>{t('心跳', 'Heartbeat')}</span>
                            <input
                              className="input mono"
                              type="number"
                              min={5}
                              step={5}
                              value={harness.heartbeatSec}
                              onChange={(event) =>
                                patchHarness(harness.harness, (item) => ({
                                  ...item,
                                  heartbeatSec: Math.max(5, Number(event.target.value) || 5),
                                }))
                              }
                            />
                          </label>
                        </div>
                        <div className="wr-engine-caps">
                          {CAPABILITY_KEYS.map((key) => {
                            const supported = harness.capabilities[key]
                            return (
                              <button
                                key={key}
                                type="button"
                                className={`chip ${supported ? 'is-on' : ''}`}
                                aria-pressed={supported}
                                onClick={() =>
                                  patchHarness(harness.harness, (item) => ({
                                    ...item,
                                    capabilities: {
                                      ...item.capabilities,
                                      [key]: !supported,
                                    },
                                  }))
                                }
                              >
                                {supported ? <Check size={9} /> : null}
                                {key}
                              </button>
                            )
                          })}
                        </div>
                        <div className="wr-engine-notes">
                          <Terminal size={12} />
                          <span className="mono">{harness.resolvedCommand || harness.endpoint}</span>
                          <em>{locale === 'zh' ? harness.notes : harness.notesEn}</em>
                          {info?.notes.map((note) => <em key={note}>{note}</em>)}
                        </div>
                      </div>
                    </article>
                  )
                })}
              </>
            ) : null}

            {section === 'autonomy' ? (
              <>
                <div className="wr-settings-card">
                  <div className="wr-settings-card__head">
                    <ShieldCheck size={15} />
                    <strong>{t('自治级别', 'Autonomy level')}</strong>
                  </div>
                  <div className="wr-autonomy-grid">
                    {AUTONOMY_LEVELS.map((level) => (
                      <button
                        key={level}
                        type="button"
                        className={`wr-autonomy-card ${draft.autonomyLevel === level ? 'is-active' : ''}`}
                        onClick={() => patch({ autonomyLevel: level })}
                      >
                        <span className="wr-autonomy-card__icon">
                          {level === 'observe' ? <LockKeyhole size={15} /> : level === 'approve-critical' ? <ShieldCheck size={15} /> : <Sparkles size={15} />}
                        </span>
                        <strong>
                          {level === 'observe'
                            ? t('每步确认', 'Observe')
                            : level === 'approve-critical'
                              ? t('仅关键点确认', 'Critical only')
                              : t('全自动跑完', 'Autonomous')}
                        </strong>
                        <span>
                          {level === 'observe'
                            ? t('每个回合结束都停下来等你。', 'Pause after every turn.')
                            : level === 'approve-critical'
                              ? t('只在审批触发条件命中时找你。', 'Only stop on configured triggers.')
                              : t('跑完后集中验收，适合低风险任务。', 'Run to completion, review afterwards.')}
                        </span>
                      </button>
                    ))}
                  </div>
                </div>

                <div className="wr-settings-card">
                  <div className="wr-settings-card__head">
                    <Workflow size={15} />
                    <strong>{t('协作护栏', 'Collaboration guardrails')}</strong>
                  </div>
                  <Toggle
                    checked={draft.oneWriterPerRepo}
                    onChange={(value) => patch({ oneWriterPerRepo: value })}
                    label={t('每个仓库同时只允许一个写入者', 'One writer per repository')}
                    detail={t('避免多个 agent 同时改同一 worktree。', 'Prevents concurrent agents writing the same worktree.')}
                  />
                  <Toggle
                    checked={draft.requireCrossReview}
                    onChange={(value) => patch({ requireCrossReview: value })}
                    label={t('完成后自动交叉检查', 'Automatic cross-review')}
                    detail={t('写完代码后让另一个引擎检查接口与风险。', 'Another engine checks contracts and risks after implementation.')}
                  />
                  <Toggle
                    checked={draft.autoContextCapsule}
                    onChange={(value) => patch({ autoContextCapsule: value })}
                    label={t('自动生成上下文胶囊', 'Auto context capsule')}
                    detail={t('交接时打包决策、改动和未决问题。', 'Package decisions, changes and open questions on handoff.')}
                  />
                  <Toggle
                    checked={draft.answerMode === 'engine'}
                    onChange={(value) => patch({ answerMode: value ? 'engine' : 'local' })}
                    label={t('问答使用真实引擎', 'Use real engines for quick answers')}
                    detail={t(
                      '关闭后问答使用本地人设回复，不启动 CLI、不读代码；调研和开发仍走真实引擎。',
                      'When off, quick answers use a local persona without a CLI or code access; research and build still use engines.',
                    )}
                  />
                  <Toggle
                    checked={draft.liveSimulation}
                    onChange={(value) => patch({ liveSimulation: value })}
                    label={t('演习模式（不写真实仓库）', 'Sandbox mode (no real writes)')}
                    detail={t('用于试跑协作流程。', 'For rehearsing the collaboration flow.')}
                  />
                </div>
              </>
            ) : null}

            {section === 'workspace' ? (
              <div className="wr-settings-card">
                <div className="wr-settings-card__head">
                  <FolderGit2 size={15} />
                  <strong>{t('Worktree 隔离', 'Worktree isolation')}</strong>
                </div>
                <SettingsRow
                  label={t('Worktree 根目录', 'Worktree root')}
                  hint={t('留空使用默认数据目录。', 'Leave empty to use the default data directory.')}
                >
                  <input
                    className="input mono"
                    value={draft.worktreeRoot}
                    onChange={(event) => patch({ worktreeRoot: event.target.value })}
                    placeholder="~/.relay-worktrees"
                  />
                </SettingsRow>
                <SettingsRow
                  label={t('分支模板', 'Branch template')}
                  hint={t('支持 {mission} / {project} / {task} / {runId}。', 'Supports {mission} / {project} / {task} / {runId}.')}
                >
                  <input
                    className="input mono"
                    value={draft.branchTemplate}
                    onChange={(event) => patch({ branchTemplate: event.target.value })}
                  />
                </SettingsRow>
                <div className="wr-settings-note">
                  <GitBranch size={12} />
                  <span>
                    {t(
                      '每个运行使用独立分支与 worktree；运行结束后 Diff 和产物仍可追溯。',
                      'Every run gets its own branch and worktree; diffs and artifacts remain traceable afterwards.',
                    )}
                  </span>
                </div>
              </div>
            ) : null}

            {section === 'approvals' ? (
              <div className="wr-settings-card">
                <div className="wr-settings-card__head">
                  <LockKeyhole size={15} />
                  <strong>{t('审批触发', 'Approval triggers')}</strong>
                </div>
                <Toggle
                  checked={draft.approvalTriggers.lockRelease}
                  onChange={(value) =>
                    patch({
                      approvalTriggers: { ...draft.approvalTriggers, lockRelease: value },
                    })
                  }
                  label={t('释放仓库写锁', 'Release writer lock')}
                  detail={t('当运行需要接管其他 agent 持有的仓库时。', 'When a run needs a repository held by another agent.')}
                />
                <Toggle
                  checked={draft.approvalTriggers.contractChange}
                  onChange={(value) =>
                    patch({
                      approvalTriggers: { ...draft.approvalTriggers, contractChange: value },
                    })
                  }
                  label={t('接口契约变化', 'Interface contract change')}
                  detail={t('checksum 变化或 owner 变更时。', 'When checksum or owner changes.')}
                />
                <Toggle
                  checked={draft.approvalTriggers.stagePromote}
                  onChange={(value) =>
                    patch({
                      approvalTriggers: { ...draft.approvalTriggers, stagePromote: value },
                    })
                  }
                  label={t('阶段推进', 'Stage promotion')}
                  detail={t('从分析进入实现、或从实现进入验证时。', 'Analysis to implementation, or implementation to verification.')}
                />
                <Toggle
                  checked={draft.approvalTriggers.externalPush}
                  onChange={(value) =>
                    patch({
                      approvalTriggers: { ...draft.approvalTriggers, externalPush: value },
                    })
                  }
                  label={t('推送到远端', 'External push')}
                  detail={t('任何越过本机 worktree 的写操作。', 'Any write that leaves the local worktree.')}
                />
              </div>
            ) : null}

            {section === 'interface' ? (
              <>
                <div className="wr-settings-card">
                  <div className="wr-settings-card__head">
                    <Languages size={15} />
                    <strong>{t('语言与主题', 'Language & theme')}</strong>
                  </div>
                  <SettingsRow label={t('界面语言', 'Language')} hint={t('所有页面即时切换。', 'Applied instantly across the app.')}>
                    <button type="button" className="button button--secondary button--sm" onClick={onToggleLocale}>
                      <Languages size={13} />
                      {locale === 'zh' ? '中文 → English' : 'English → 中文'}
                    </button>
                  </SettingsRow>
                  <SettingsRow label={t('主题', 'Theme')} hint={t('深色作战室或浅色控制台。', 'Dark war room or light control deck.')}>
                    <button type="button" className="button button--secondary button--sm" onClick={onToggleTheme}>
                      {theme === 'dark' ? <Sun size={13} /> : <Moon size={13} />}
                      {theme === 'dark' ? t('切换浅色', 'Switch to light') : t('切换深色', 'Switch to dark')}
                    </button>
                  </SettingsRow>
                </div>
                <div className="wr-settings-card">
                  <div className="wr-settings-card__head">
                    <Gauge size={15} />
                    <strong>{t('信息密度与动效', 'Density & motion')}</strong>
                  </div>
                  <SettingsRow label={t('信息密度', 'Density')} hint={t('影响节点、列表与卡片的间距。', 'Affects spacing in nodes, lists and cards.')}>
                    <select
                      className="input"
                      value={draft.density}
                      onChange={(event) => patch({ density: event.target.value as DensityMode })}
                    >
                      <option value="compact">compact</option>
                      <option value="comfortable">comfortable</option>
                    </select>
                  </SettingsRow>
                  <SettingsRow label={t('动效', 'Motion')} hint={t('减少动效会关闭粒子和脉冲。', 'Reduced motion disables particles and pulses.')}>
                    <select
                      className="input"
                      value={draft.motionMode}
                      onChange={(event) => patch({ motionMode: event.target.value as MotionMode })}
                    >
                      <option value="full">full</option>
                      <option value="reduced">reduced</option>
                    </select>
                  </SettingsRow>
                </div>
              </>
            ) : null}

            {section === 'projects' ? (
              <div className="wr-settings-stack">
                {projects.length === 0 ? (
                  <div className="wr-settings-card">
                    <span className="muted">{t('还没有注册仓库。', 'No repositories registered yet.')}</span>
                  </div>
                ) : null}
                {projects.map((project) => (
                  <div className="wr-settings-card" key={project.id}>
                    <div className="wr-settings-card__head">
                      <span className="project-code">{project.code}</span>
                      <strong>{locale === 'zh' ? project.name : project.nameEn || project.name}</strong>
                      {project.writerLock ? (
                        <span className="pill pill--warn">{t('写锁中', 'Locked')}</span>
                      ) : (
                        <span className="pill pill--ok">{t('空闲', 'Idle')}</span>
                      )}
                    </div>
                    <div className="wr-project-row">
                      <span className="mono">{project.path}</span>
                      <span className="muted mono">{project.branch}</span>
                    </div>
                    <div className="wr-project-engines">
                      <span className="mono-label">{t('允许引擎', 'Allowed engines')}</span>
                      {HARNESS_SEQUENCE.map((harness) => {
                        const on = project.allowedHarnesses.includes(harness)
                        return (
                          <button
                            key={harness}
                            type="button"
                            className={`wr-project-engine ${on ? 'is-on' : ''}`}
                            onClick={() => toggleProjectHarness(project, harness)}
                          >
                            <Cpu size={11} />
                            {harness}
                          </button>
                        )
                      })}
                      <button
                        type="button"
                        className={`wr-project-engine ${project.autoCrossReview ? 'is-on' : ''}`}
                        onClick={() =>
                          void onUpdateProject(project.id, {
                            autoCrossReview: !project.autoCrossReview,
                          })
                        }
                      >
                        <ShieldCheck size={11} />
                        {t('交叉审查', 'Cross-review')}
                      </button>
                    </div>
                    <SettingsRow
                      label={t('仓库 Worktree 根目录', 'Repository worktree root')}
                      hint={t('留空继承平台设置；失焦后保存。', 'Inherit platform setting when empty; saved on blur.')}
                    >
                      <input
                        key={`${project.id}:${project.worktreeRoot}`}
                        className="input mono"
                        defaultValue={project.worktreeRoot}
                        placeholder={draft.worktreeRoot}
                        onBlur={(event) => {
                          const value = event.target.value.trim()
                          if (value && value !== project.worktreeRoot) {
                            void onUpdateProject(project.id, { worktreeRoot: value })
                          }
                        }}
                      />
                    </SettingsRow>
                  </div>
                ))}
              </div>
            ) : null}

            {section === 'about' ? (
              <>
                <div className="wr-settings-card">
                  <div className="wr-settings-card__head">
                    <Server size={15} />
                    <strong>{t('本机控制平面', 'Local control plane')}</strong>
                  </div>
                  <div className="wr-about-grid">
                    <div>
                      <span>{t('REST / SSE', 'REST / SSE')}</span>
                      <strong className="mono">{controlOrigin}</strong>
                    </div>
                    <div>
                      <span>MCP</span>
                      <strong className="mono">{controlOrigin}/mcp</strong>
                    </div>
                    <div>
                      <span>{t('数据边界', 'Data boundary')}</span>
                      <strong>{t('仅本机回环地址', 'Loopback only by default')}</strong>
                    </div>
                    <div>
                      <span>{t('分享 / 多用户', 'Sharing / multi-user')}</span>
                      <strong>{t('关闭 · 单人工作台', 'Off · single-user workspace')}</strong>
                    </div>
                  </div>
                  <div className="wr-settings-note">
                    <Network size={12} />
                    <span>
                      {t(
                        'MCP 控制面与 REST 共用服务层，AI 可以读取状态、创建任务、管理仓库与运行。',
                        'The MCP control plane shares the service layer with REST; AI can read state, create tasks and manage repos/runs.',
                      )}
                    </span>
                  </div>
                </div>

                <div className="wr-settings-card">
                  <div className="wr-settings-card__head">
                    <Layers size={15} />
                    <strong>{t('当前配置快照', 'Current snapshot')}</strong>
                  </div>
                  <div className="wr-about-stat-row">
                    <span><Bot size={13} />{draft.harnesses.length} {t('个引擎', 'engines')}</span>
                    <span><FolderGit2 size={13} />{projects.length} {t('个仓库', 'repos')}</span>
                    <span><Activity size={13} />{draft.autonomyLevel}</span>
                    <span><LockKeyhole size={13} />{Object.values(draft.approvalTriggers).filter(Boolean).length} {t('个审批条件', 'triggers')}</span>
                  </div>
                  <div className="wr-settings-note">
                    <Trash2 size={12} />
                    <span>
                      {t(
                        '恢复默认只影响平台配置；已注册仓库、运行记录与产物不会被删除。',
                        'Resetting only restores platform config; projects, runs and artifacts are untouched.',
                      )}
                    </span>
                  </div>
                </div>
              </>
            ) : null}
          </div>

          <footer className="wr-settings-footer">
            <span className={dirty ? 'is-dirty' : ''}>
              <span className={`wr-dot ${dirty ? 'wr-dot--warn' : 'wr-dot--done'}`} />
              {dirty ? t('有未保存的修改', 'Unsaved changes') : t('配置已同步', 'Configuration synced')}
            </span>
            <div>
              <button type="button" className="button button--ghost button--sm" onClick={onClose}>
                {t('关闭', 'Close')}
              </button>
              <button
                type="button"
                className="button button--primary"
                disabled={applying || !dirty}
                onClick={() => void handleSave()}
              >
                {applying ? <RefreshCw size={14} className="spin" /> : <Save size={14} />}
                {t('保存平台配置', 'Save config')}
              </button>
            </div>
          </footer>
        </div>
      </section>
    </div>
  )
}
