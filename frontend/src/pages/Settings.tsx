import {
  Activity,
  AlertTriangle,
  Check,
  Cpu,
  FolderGit2,
  GitBranch,
  Languages,
  LockKeyhole,
  Network,
  Radio,
  RefreshCw,
  RotateCcw,
  Route,
  Save,
  ScanLine,
  ShieldCheck,
  Workflow,
} from 'lucide-react'
import { useEffect, useRef, useState } from 'react'
import type {
  ApprovalTriggers,
  AutonomyLevel,
  DensityMode,
  EngineConfigInfo,
  Harness,
  HarnessCapabilities,
  HarnessConfig,
  HarnessMode,
  Locale,
  MotionMode,
  PlatformConfig,
  Project,
  ToastMessage,
} from '../types'
import type { ReactNode } from 'react'
import { useLocale } from '../LocaleContext'
import { HarnessTag } from '../components/HarnessTag'
import { Collapsible } from '../components/ui/Collapsible'
import { NumberStepper } from '../components/ui/NumberStepper'
import { Picker } from '../components/ui/Picker'
import {
  apiErrorMessage,
  getEngineConfigs,
  saveEngineConfig,
} from '../api'
import { pick } from '../i18n'
import {
  formatTimestamp,
  getAutonomyLevelLabel,
  getHarnessModeLabel,
  getRunnerStatusLabel,
  harnessOrder,
} from '../utils'

interface SettingsProps {
  config: PlatformConfig
  projects: Project[]
  locale: Locale
  onConfigChange: (config: PlatformConfig) => void
  onSaveConfig: (config: PlatformConfig) => Promise<boolean>
  onResetConfig: () => Promise<boolean>
  onProbe: (target: Harness | 'all') => Promise<boolean>
  onProjectRoutingChange: (
    projectId: string,
    patch: Partial<Pick<Project, 'allowedHarnesses' | 'autoCrossReview' | 'worktreeRoot'>>,
  ) => Promise<void>
  onLocaleChange: (locale: Locale) => void
  onToast: (toast: ToastMessage) => void
}

const harnessSequence: Harness[] = ['DSH', 'OPENCODE', 'PI']
const harnessModes: HarnessMode[] = ['cli-stream', 'pty-supervisor', 'local-api']
const autonomySequence: AutonomyLevel[] = [
  'observe',
  'approve-critical',
  'autonomous-audited',
]
const capabilitySequence: Array<keyof HarnessCapabilities> = [
  'structuredEvents',
  'midRunInput',
  'pause',
  'resume',
  'approval',
  'usage',
]
const triggerSequence: Array<keyof ApprovalTriggers> = [
  'lockRelease',
  'contractChange',
  'stagePromote',
  'externalPush',
]

export function Settings({
  config,
  projects,
  locale,
  onConfigChange,
  onSaveConfig,
  onResetConfig,
  onProbe,
  onProjectRoutingChange,
  onLocaleChange,
  onToast,
}: SettingsProps) {
  const { copy, t } = useLocale()
  const [probing, setProbing] = useState<Harness | 'all' | null>(null)
  const [saved, setSaved] = useState(false)
  const [activeSection, setActiveSection] = useState('settings-harnesses')
  const [engineConfigs, setEngineConfigs] = useState<
    Partial<Record<Harness, EngineConfigInfo>>
  >({})
  const [enginesLoading, setEnginesLoading] = useState(false)
  const [engineSaving, setEngineSaving] = useState<Harness | null>(null)
  const [engineSaved, setEngineSaved] = useState<Harness | null>(null)
  const [engineError, setEngineError] = useState<string | null>(null)
  const savedTimer = useRef<number | null>(null)
  const engineSavedTimer = useRef<number | null>(null)

  useEffect(
    () => () => {
      if (savedTimer.current !== null) window.clearTimeout(savedTimer.current)
      if (engineSavedTimer.current !== null) {
        window.clearTimeout(engineSavedTimer.current)
      }
    },
    [],
  )

  const patchConfig = (patch: Partial<PlatformConfig>) => {
    onConfigChange({ ...config, ...patch })
  }

  const patchHarness = (
    target: Harness,
    updater: (harness: HarnessConfig) => HarnessConfig,
  ) => {
    onConfigChange({
      ...config,
      harnesses: config.harnesses.map((harness) =>
        harness.harness === target ? updater(harness) : harness,
      ),
    })
  }

  const refreshEngineConfigs = async () => {
    setEnginesLoading(true)
    setEngineError(null)
    try {
      const engines = await getEngineConfigs()
      setEngineConfigs(
        Object.fromEntries(
          engines.map((engine) => [engine.harness, engine]),
        ) as Partial<Record<Harness, EngineConfigInfo>>,
      )
    } catch (error) {
      setEngineError(apiErrorMessage(error, locale))
    } finally {
      setEnginesLoading(false)
    }
  }

  useEffect(() => {
    void refreshEngineConfigs()
    // The engine catalogs are local files; load them once when Settings opens.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [])

  const handleSaveEngine = async (target: Harness) => {
    const harness = config.harnesses.find((item) => item.harness === target)
    if (!harness) return
    setEngineSaving(target)
    setEngineError(null)
    try {
      const result = await saveEngineConfig(target, {
        provider: harness.provider,
        model: harness.defaultModel,
        reasoningEffort: harness.reasoningEffort,
      })
      setEngineConfigs((current) => ({
        ...current,
        [target]: result.engine,
      }))
      setEngineSaved(target)
      if (engineSavedTimer.current !== null) {
        window.clearTimeout(engineSavedTimer.current)
      }
      engineSavedTimer.current = window.setTimeout(() => {
        setEngineSaved(null)
        engineSavedTimer.current = null
      }, 2200)
      const note = result.notes[0] ?? t('引擎配置已应用。', 'Engine config applied.')
      onToast({ title: note })
    } catch (error) {
      setEngineError(apiErrorMessage(error, locale))
    } finally {
      setEngineSaving(null)
    }
  }

  const runProbe = async (target: Harness | 'all') => {
    setProbing(target)
    try {
      const ok = await onProbe(target)
      if (ok) onToast({ title: copy.settings.probeToast })
    } finally {
      setProbing(null)
    }
  }

  const handleSave = async () => {
    const ok = await onSaveConfig(config)
    if (!ok) {
      setSaved(false)
      return
    }
    setSaved(true)
    if (savedTimer.current !== null) window.clearTimeout(savedTimer.current)
    savedTimer.current = window.setTimeout(() => {
      setSaved(false)
      savedTimer.current = null
    }, 1800)
  }

  const handleReset = async () => {
    const ok = await onResetConfig()
    if (!ok) return
    onToast({ title: copy.settings.resetToast })
    setSaved(false)
    if (savedTimer.current !== null) window.clearTimeout(savedTimer.current)
    savedTimer.current = null
  }

  const toggleProjectHarness = (projectId: string, harness: Harness) => {
    const project = projects.find((candidate) => candidate.id === projectId)
    if (!project || (project.allowedHarnesses.length === 1 && project.allowedHarnesses.includes(harness))) {
      return
    }
    const allowed = project.allowedHarnesses.includes(harness)
    const nextHarnesses = allowed
      ? project.allowedHarnesses.filter((candidate) => candidate !== harness)
      : [...project.allowedHarnesses, harness].sort(
          (left, right) => harnessOrder(left) - harnessOrder(right),
        )
    void onProjectRoutingChange(projectId, { allowedHarnesses: nextHarnesses })
  }

  const toggleAutoCrossReview = (projectId: string) => {
    const project = projects.find((candidate) => candidate.id === projectId)
    if (!project) return
    void onProjectRoutingChange(projectId, {
      autoCrossReview: !project.autoCrossReview,
    })
  }

  const enabledHarnesses = config.harnesses.filter((harness) => harness.enabled).length
  const lockedProjects = projects.filter((project) => project.writerLock).length
  const triggerCopy: Record<
    keyof ApprovalTriggers,
    { label: string; description: string }
  > = {
    lockRelease: {
      label: copy.settings.sections.approvals.lockReleaseLabel,
      description: copy.settings.sections.approvals.lockReleaseDesc,
    },
    contractChange: {
      label: copy.settings.sections.approvals.contractChangeLabel,
      description: copy.settings.sections.approvals.contractChangeDesc,
    },
    stagePromote: {
      label: copy.settings.sections.approvals.stagePromoteLabel,
      description: copy.settings.sections.approvals.stagePromoteDesc,
    },
    externalPush: {
      label: copy.settings.sections.approvals.externalPushLabel,
      description: copy.settings.sections.approvals.externalPushDesc,
    },
  }
  const sectionLinks = [
    {
      id: 'settings-harnesses',
      label: t('执行引擎', 'Execution engines'),
      icon: <Cpu size={15} aria-hidden="true" />,
    },
    {
      id: 'settings-autonomy',
      label: t('自治与护栏', 'Autonomy & guardrails'),
      icon: <ShieldCheck size={15} aria-hidden="true" />,
    },
    {
      id: 'settings-workspace',
      label: t('隔离工作区', 'Isolated workspaces'),
      icon: <FolderGit2 size={15} aria-hidden="true" />,
    },
    {
      id: 'settings-approvals',
      label: t('审批触发', 'Approval triggers'),
      icon: <LockKeyhole size={15} aria-hidden="true" />,
    },
    {
      id: 'settings-preferences',
      label: t('界面偏好', 'Interface preferences'),
      icon: <Languages size={15} aria-hidden="true" />,
    },
    {
      id: 'settings-routing',
      label: t('项目路由', 'Project routing'),
      icon: <Route size={15} aria-hidden="true" />,
    },
  ]

  return (
    <div className="page settings-page">
      <header className="page-header settings-page-header">
        <div>
          <div className="page-kicker">{copy.pages.settings.kicker}</div>
          <h1 className="page-title">{copy.pages.settings.title}</h1>
          <p className="page-subtitle">{copy.pages.settings.subtitle}</p>
        </div>
        <div className="settings-header-meta">
          <span className="chip chip--amber">{copy.meta.demoTag}</span>
          <span className="settings-header-stat mono">
            <Activity size={13} aria-hidden="true" />
            {t(
              `${enabledHarnesses}/${config.harnesses.length} 引擎启用`,
              `${enabledHarnesses}/${config.harnesses.length} enabled`,
            )}
          </span>
          <span className="settings-header-stat mono">
            <LockKeyhole size={13} aria-hidden="true" />
            {t(`${lockedProjects} 个写锁`, `${lockedProjects} writer locks`)}
          </span>
        </div>
      </header>

      <div className="settings-layout">
        <aside className="settings-index" aria-label={t('配置分区导航', 'Settings sections')}>
          <div className="settings-index-head">
            <span className="mono-label">{t('配置分区', 'Sections')}</span>
            <span className="settings-live-mark">
              <span className="dot dot--online" aria-hidden="true" />
              {t('保存后生效', 'Applied on save')}
            </span>
          </div>
          <nav className="settings-index-nav">
            {sectionLinks.map((section, index) => (
              <button
                key={section.id}
                type="button"
                className={`settings-index-link ${
                  activeSection === section.id ? 'is-active' : ''
                }`}
                aria-current={activeSection === section.id ? 'true' : undefined}
                onClick={() => setActiveSection(section.id)}
              >
                <span className="settings-index-icon">{section.icon}</span>
                <span>{section.label}</span>
                <span className="settings-index-number mono">
                  {String(index + 1).padStart(2, '0')}
                </span>
              </button>
            ))}
          </nav>
          <p className="settings-index-note">
            {t(
              '切换先进入当前编辑态；点击保存后写入本机后端并影响后续派发。',
              'Changes stay in a local draft until saved; saving writes them to the local backend.',
            )}
          </p>
        </aside>

        <div className="settings-content">
          <section
            className="settings-section"
            id="settings-harnesses"
            aria-labelledby="settings-harnesses-title"
            hidden={activeSection !== 'settings-harnesses'}
          >
            <SettingsSectionHeader
              index="01"
              titleId="settings-harnesses-title"
              title={copy.settings.sections.harnesses.title}
              subtitle={copy.settings.sections.harnesses.subtitle}
              action={
                <button
                  type="button"
                  className="button button--sm button--ghost"
                  onClick={() => runProbe('all')}
                  disabled={probing !== null}
                >
                  <ScanLine size={14} aria-hidden="true" />
                  {copy.actions.probeAll}
                </button>
              }
            />

            {engineError ? (
              <div className="engine-config-error" role="alert">
                <AlertTriangle size={14} aria-hidden="true" />
                <span>{engineError}</span>
              </div>
            ) : null}

            <div className="harness-stack">
              {config.harnesses.map((harness, index) => {
                const isProbing =
                  probing === 'all' || probing === harness.harness
                const engineInfo = engineConfigs[harness.harness]
                const providerChoices = Array.from(
                  new Set([
                    ...(engineInfo?.providers ?? []).map((provider) => provider.id),
                    ...(harness.provider ? [harness.provider] : []),
                  ]),
                )
                const selectedProviderModels =
                  engineInfo?.providers.find(
                    (provider) => provider.id === harness.provider,
                  )?.models ??
                  engineInfo?.providers.flatMap((provider) => provider.models) ??
                  []
                const modelOptions = selectedProviderModels.map((model) => ({
                  value: model.id,
                  label: model.id,
                  description:
                    model.name && model.name !== model.id
                      ? model.name
                      : undefined,
                }))
                if (
                  harness.defaultModel &&
                  !modelOptions.some(
                    (option) => option.value === harness.defaultModel,
                  )
                ) {
                  modelOptions.unshift({
                    value: harness.defaultModel,
                    label: harness.defaultModel,
                    description: t('自定义 / 未在引擎目录中', 'Custom / not in catalog'),
                  })
                }
                const selectedModel = selectedProviderModels.find(
                  (model) => model.id === harness.defaultModel,
                )
                const reasoningChoices = Array.from(
                  new Set([
                    ...(selectedModel?.reasoning.length
                      ? selectedModel.reasoning
                      : engineInfo?.reasoningOptions ?? []),
                    ...(harness.reasoningEffort
                      ? [harness.reasoningEffort]
                      : []),
                  ]),
                )
                const isEngineSaving = engineSaving === harness.harness
                return (
                  <article
                    key={harness.harness}
                    className={`harness-panel ${
                      harness.enabled ? '' : 'is-disabled'
                    } ${isProbing ? 'is-probing' : ''}`}
                    aria-busy={isProbing}
                  >
                    <span className="harness-scan" aria-hidden="true" />
                    <header className="harness-panel-head">
                      <div className="harness-identity">
                        <span className="harness-sequence mono">
                          {String(index + 1).padStart(2, '0')}
                        </span>
                        <div>
                          <div className="harness-name-row">
                            <HarnessTag harness={harness.harness} />
                            <span
                              className={`harness-status harness-status--${harness.status}`}
                            >
                              <span
                                className={`dot dot--${harness.status}`}
                                aria-hidden="true"
                              />
                              {getRunnerStatusLabel(harness.status, locale)}
                            </span>
                          </div>
                          <p className="harness-mode-caption">
                            {getHarnessModeLabel(harness.mode, locale)}
                          </p>
                        </div>
                      </div>
                      <div className="harness-head-actions">
                        <span className="harness-enable-label">
                          {copy.settings.sections.harnesses.enabledLabel}
                        </span>
                        <Switch
                          checked={harness.enabled}
                          label={`${copy.settings.sections.harnesses.enabledLabel} ${harness.harness}`}
                          onChange={(enabled) =>
                            patchHarness(harness.harness, (current) => ({
                              ...current,
                              enabled,
                              status: enabled ? 'online' : 'offline',
                            }))
                          }
                        />
                      </div>
                    </header>

                    <div className="harness-telemetry">
                      <div className="harness-telemetry-item">
                        <span className="mono-label">
                          {copy.settings.sections.harnesses.latencyLabel}
                        </span>
                        <strong className="mono">{harness.latencyMs} ms</strong>
                      </div>
                      <div className="harness-telemetry-item">
                        <span className="mono-label">
                          {copy.settings.sections.harnesses.queueLabel}
                        </span>
                        <strong className="mono">{harness.queue}</strong>
                      </div>
                      <div className="harness-telemetry-item">
                        <span className="mono-label">
                          {copy.settings.sections.harnesses.lastProbeLabel}
                        </span>
                        <strong className="mono">
                          {harness.lastProbeAt
                            ? formatTimestamp(harness.lastProbeAt, locale)
                            : '—'}
                        </strong>
                      </div>
                      <button
                        type="button"
                        className="button button--sm harness-probe-button"
                        onClick={() => runProbe(harness.harness)}
                        disabled={probing !== null}
                      >
                        <ScanLine size={13} aria-hidden="true" />
                        {copy.actions.probeOne}
                      </button>
                    </div>

                    <div className="harness-command-row">
                      <span className="mono-label">
                        {t('本机命令', 'Resolved command')}
                      </span>
                      <code className="mono">
                        {harness.resolvedCommand ?? harness.harness.toLowerCase()}
                      </code>
                    </div>

                    <div className="engine-config">
                      <div className="engine-config-head">
                        <div>
                          <span className="mono-label">
                            {t('引擎模型配置', 'Engine model')}
                          </span>
                          <p className="engine-config-current mono">
                            {harness.provider || '—'}/
                            {harness.defaultModel || '—'}
                            {harness.reasoningEffort
                              ? ` · ${harness.reasoningEffort}`
                              : ''}
                          </p>
                        </div>
                        <div className="engine-config-actions">
                          <button
                            type="button"
                            className="button button--ghost button--sm"
                            onClick={() => void refreshEngineConfigs()}
                            disabled={enginesLoading}
                          >
                            <RefreshCw
                              size={13}
                              aria-hidden="true"
                              className={enginesLoading ? 'spin' : ''}
                            />
                            {t('读取引擎', 'Read engine')}
                          </button>
                          <button
                            type="button"
                            className="button button--secondary button--sm"
                            onClick={() => void handleSaveEngine(harness.harness)}
                            disabled={
                              isEngineSaving ||
                              engineInfo?.supportsNativeWrite === false
                            }
                          >
                            <Save size={13} aria-hidden="true" />
                            {isEngineSaving
                              ? t('应用中…', 'Applying…')
                              : engineSaved === harness.harness
                                ? t('已应用', 'Applied')
                                : t('保存到引擎', 'Save to engine')}
                          </button>
                        </div>
                      </div>

                      <div className="engine-config-grid">
                        <div className="field harness-field">
                          <span className="field-label">
                            {t('供应商', 'Provider')}
                          </span>
                          <Picker
                            value={harness.provider}
                            options={providerChoices.map((provider) => ({
                              value: provider,
                              label: provider,
                            }))}
                            onChange={(provider) =>
                              patchHarness(harness.harness, (current) => {
                                const models =
                                  engineInfo?.providers.find(
                                    (item) => item.id === provider,
                                  )?.models ?? []
                                const keepModel = models.some(
                                  (model) => model.id === current.defaultModel,
                                )
                                return {
                                  ...current,
                                  provider,
                                  defaultModel:
                                    keepModel || models.length === 0
                                      ? current.defaultModel
                                      : models[0].id,
                                }
                              })
                            }
                            ariaLabel={t('供应商', 'Provider')}
                            placeholder="—"
                          />
                        </div>

                        <div className="field harness-field">
                          <span className="field-label">
                            {t('模型', 'Model')}
                          </span>
                          <Picker
                            value={harness.defaultModel}
                            options={modelOptions}
                            onChange={(defaultModel) =>
                              patchHarness(harness.harness, (current) => {
                                const model = engineInfo?.providers
                                  .find(
                                    (provider) =>
                                      provider.id === current.provider,
                                  )
                                  ?.models.find(
                                    (item) => item.id === defaultModel,
                                  )
                                const reasoningStillValid =
                                  !current.reasoningEffort ||
                                  !model?.reasoning.length ||
                                  model.reasoning.includes(
                                    current.reasoningEffort,
                                  )
                                return {
                                  ...current,
                                  defaultModel,
                                  reasoningEffort: reasoningStillValid
                                    ? current.reasoningEffort
                                    : '',
                                }
                              })
                            }
                            ariaLabel={t('模型', 'Model')}
                            placeholder={t('选择模型', 'Choose a model')}
                            emptyLabel={t(
                              '没有可用模型，请先读取引擎',
                              'No models; read the engine first',
                            )}
                          />
                        </div>

                        <div className="field harness-field">
                          <span className="field-label">
                            {t('推理强度', 'Reasoning effort')}
                          </span>
                          <Picker
                            value={harness.reasoningEffort}
                            options={[
                              {
                                value: '',
                                label: t('默认（跟随引擎）', 'Default (engine)'),
                              },
                              ...reasoningChoices.map((level) => ({
                                value: level,
                                label: level,
                              })),
                            ]}
                            onChange={(reasoningEffort) =>
                              patchHarness(harness.harness, (current) => ({
                                ...current,
                                reasoningEffort,
                              }))
                            }
                            ariaLabel={t('推理强度', 'Reasoning effort')}
                            placeholder={t('默认（跟随引擎）', 'Default (engine)')}
                          />
                        </div>
                      </div>

                      {engineInfo ? (
                        <div className="engine-config-native">
                          <div className="engine-config-native-row">
                            <span className="mono-label">
                              {t('原生配置', 'Native config')}
                            </span>
                            <span className="mono">
                              {engineInfo.native.provider || '—'}/
                              {engineInfo.native.model || '—'}
                              {engineInfo.native.reasoningEffort
                                ? ` · ${engineInfo.native.reasoningEffort}`
                                : ''}
                            </span>
                          </div>
                          {engineInfo.native.configPath ? (
                            <code className="mono">
                              {engineInfo.native.configPath}
                            </code>
                          ) : null}
                          {engineInfo.notes[0] ? (
                            <p className="engine-config-hint">
                              {engineInfo.notes[0]}
                            </p>
                          ) : null}
                          {engineInfo.native.warnings.map((warning) => (
                            <p className="engine-config-warning" key={warning}>
                              <AlertTriangle size={12} aria-hidden="true" />
                              {warning}
                            </p>
                          ))}
                        </div>
                      ) : null}

                      <p className="engine-config-hint">
                        {t(
                          '修改后点击「保存到引擎」写入本机 CLI 配置；底部「保存配置」只保存控制面设置。',
                          'Use “Save to engine” to write the local CLI config; the bottom “Save config” only stores control-plane settings.',
                        )}
                      </p>
                      <p className="engine-config-hint mono">
                        {t('RELAY 下发', 'RELAY dispatch')}:{' '}
                        {harness.harness === 'PI'
                          ? `--provider ${harness.provider || '…'} --model ${
                              harness.defaultModel || '…'
                            }${
                              harness.reasoningEffort
                                ? ` --thinking ${harness.reasoningEffort}`
                                : ''
                            }`
                          : harness.harness === 'OPENCODE'
                            ? `--model ${harness.provider || '…'}/${
                                harness.defaultModel || '…'
                              }${
                                harness.reasoningEffort
                                  ? `#${harness.reasoningEffort}`
                                  : ''
                              }`
                            : `headless profile · ${harness.provider || '…'}/${
                                harness.defaultModel || '…'
                              }${
                                harness.reasoningEffort
                                  ? ` · ${harness.reasoningEffort}`
                                  : ''
                              }`}
                      </p>
                    </div>

                    <div className="harness-fields harness-fields--primary">
                      <div className="harness-number-grid">
                        <NumberField
                          label={copy.settings.sections.harnesses.maxConcurrencyLabel}
                          value={harness.maxConcurrency}
                          min={1}
                          onChange={(value) =>
                            patchHarness(harness.harness, (current) => ({
                              ...current,
                              maxConcurrency: value,
                            }))
                          }
                        />
                        <NumberField
                          label={copy.settings.sections.harnesses.stallTimeoutLabel}
                          value={harness.stallTimeoutSec}
                          min={30}
                          onChange={(value) =>
                            patchHarness(harness.harness, (current) => ({
                              ...current,
                              stallTimeoutSec: value,
                            }))
                          }
                        />
                        <NumberField
                          label={copy.settings.sections.harnesses.heartbeatLabel}
                          value={harness.heartbeatSec}
                          min={5}
                          onChange={(value) =>
                            patchHarness(harness.harness, (current) => ({
                              ...current,
                              heartbeatSec: value,
                            }))
                          }
                        />
                      </div>
                    </div>

                    <Collapsible
                      className="harness-advanced"
                      summary={t('连接模式与高级能力', 'Connection mode & capabilities')}
                      meta={`${
                        capabilitySequence.filter(
                          (key) => harness.capabilities[key],
                        ).length
                      }/${capabilitySequence.length}`}
                    >
                      <div className="harness-advanced__body">
                        <div className="harness-advanced__grid">
                          <div className="field harness-field">
                            <span
                              className="field-label"
                              id={`${harness.harness}-mode-label`}
                            >
                              {copy.settings.sections.harnesses.modeLabel}
                            </span>
                            <div
                              className="segmented harness-mode-tabs"
                              role="group"
                              aria-labelledby={`${harness.harness}-mode-label`}
                            >
                              {harnessModes.map((mode) => (
                                <button
                                  key={mode}
                                  type="button"
                                  className={harness.mode === mode ? 'is-active' : ''}
                                  data-tooltip={
                                    mode === 'cli-stream'
                                      ? copy.harnessModes[mode].description
                                      : t(
                                          '当前适配器仅实现 CLI 流式模式；PTY 与 local-api 尚未接通。',
                                          'Current adapters only implement CLI streaming; PTY and local-api are not wired yet.',
                                        )
                                  }
                                  aria-pressed={harness.mode === mode}
                                  disabled={mode !== 'cli-stream'}
                                  onClick={() =>
                                    patchHarness(harness.harness, (current) => ({
                                      ...current,
                                      mode,
                                    }))
                                  }
                                >
                                  {getHarnessModeLabel(mode, locale)}
                                </button>
                              ))}
                            </div>
                            <p className="field-hint harness-mode-description">
                              {copy.harnessModes[harness.mode].description}
                            </p>
                            <p className="field-hint">
                              {t(
                                '当前后端只接通 CLI 流式传输；其他模式保留为后续扩展。',
                                'The backend currently implements CLI streaming only; other modes are reserved.',
                              )}
                            </p>
                          </div>

                          <label className="field harness-field">
                            <span className="field-label">
                              {copy.settings.sections.harnesses.endpointLabel}
                            </span>
                            <input
                              className="input mono"
                              value={harness.endpoint}
                              onChange={(event) =>
                                patchHarness(harness.harness, (current) => ({
                                  ...current,
                                  endpoint: event.target.value,
                                }))
                              }
                            />
                          </label>
                        </div>

                        <div className="harness-capability-block">
                          <div className="harness-block-head">
                            <span className="mono-label">
                              {copy.settings.sections.harnesses.capabilitiesLabel}
                            </span>
                            <span className="mono harness-capability-count">
                              {
                                capabilitySequence.filter(
                                  (key) => harness.capabilities[key],
                                ).length
                              }
                              /{capabilitySequence.length}
                            </span>
                          </div>
                          <div className="harness-capability-grid">
                            {capabilitySequence.map((capability) => {
                              const supported = harness.capabilities[capability]
                              return (
                                <button
                                  key={capability}
                                  type="button"
                                  className={`capability-toggle ${
                                    supported ? 'is-on' : ''
                                  }`}
                                  aria-pressed={supported}
                                  onClick={() =>
                                    patchHarness(harness.harness, (current) => ({
                                      ...current,
                                      capabilities: {
                                        ...current.capabilities,
                                        [capability]: !supported,
                                      },
                                    }))
                                  }
                                >
                                  <span className="capability-check" aria-hidden="true">
                                    {supported ? <Check size={12} /> : null}
                                  </span>
                                  <span>
                                    {copy.harnessCapabilityLabels[capability]}
                                  </span>
                                </button>
                              )
                            })}
                          </div>
                        </div>

                        <div className="harness-notes">
                          <span className="mono-label">
                            {copy.settings.sections.harnesses.notesLabel}
                          </span>
                          <p>{pick(locale, harness.notes, harness.notesEn)}</p>
                        </div>
                      </div>
                    </Collapsible>
                  </article>
                )
              })}
            </div>
          </section>

          <section
            className="settings-section"
            id="settings-autonomy"
            aria-labelledby="settings-autonomy-title"
            hidden={activeSection !== 'settings-autonomy'}
          >
            <SettingsSectionHeader
              index="02"
              titleId="settings-autonomy-title"
              title={copy.settings.sections.autonomy.title}
              subtitle={copy.settings.sections.autonomy.subtitle}
            />

            <div className="autonomy-layout">
              <div className="autonomy-levels">
                <span className="mono-label">
                  {copy.settings.sections.autonomy.levelLabel}
                </span>
                <div
                  className="autonomy-options"
                  role="radiogroup"
                  aria-label={copy.settings.sections.autonomy.levelLabel}
                >
                  {autonomySequence.map((level) => (
                    <button
                      key={level}
                      type="button"
                      role="radio"
                      aria-checked={config.autonomyLevel === level}
                      className={`autonomy-option ${
                        config.autonomyLevel === level ? 'is-active' : ''
                      }`}
                      onClick={() => patchConfig({ autonomyLevel: level })}
                    >
                      <span className="autonomy-radio" aria-hidden="true">
                        <span />
                      </span>
                      <span className="autonomy-copy">
                        <strong>{getAutonomyLevelLabel(level, locale)}</strong>
                        <span>{copy.autonomyLevels[level].description}</span>
                      </span>
                    </button>
                  ))}
                </div>
              </div>

              <div className="policy-list">
                <PolicySwitch
                  title={copy.settings.sections.autonomy.oneWriterLabel}
                  description={copy.settings.sections.autonomy.oneWriterDesc}
                  hint={copy.tooltips.oneWriterPolicy}
                  checked={config.oneWriterPerRepo}
                  onChange={(checked) =>
                    patchConfig({ oneWriterPerRepo: checked })
                  }
                />
                <PolicySwitch
                  title={copy.settings.sections.autonomy.crossReviewLabel}
                  description={copy.settings.sections.autonomy.crossReviewDesc}
                  hint={copy.tooltips.crossReviewPolicy}
                  checked={config.requireCrossReview}
                  onChange={(checked) =>
                    patchConfig({ requireCrossReview: checked })
                  }
                />
                <PolicySwitch
                  title={copy.settings.sections.autonomy.contextCapsuleLabel}
                  description={copy.settings.sections.autonomy.contextCapsuleDesc}
                  hint={copy.tooltips.contextCapsulePolicy}
                  checked={config.autoContextCapsule}
                  onChange={(checked) =>
                    patchConfig({ autoContextCapsule: checked })
                  }
                />
              </div>
            </div>
          </section>

          <section
            className="settings-section"
            id="settings-workspace"
            aria-labelledby="settings-workspace-title"
            hidden={activeSection !== 'settings-workspace'}
          >
            <SettingsSectionHeader
              index="03"
              titleId="settings-workspace-title"
              title={copy.settings.sections.workspace.title}
              subtitle={copy.settings.sections.workspace.subtitle}
            />
            <div className="workspace-fields">
              <label className="field">
                <span className="field-label">
                  {copy.settings.sections.workspace.worktreeRootLabel}
                </span>
                <input
                  className="input mono"
                  value={config.worktreeRoot}
                  onChange={(event) =>
                    patchConfig({ worktreeRoot: event.target.value })
                  }
                />
                <span className="field-hint">
                  {copy.settings.sections.workspace.worktreeRootHint}
                </span>
              </label>
              <label className="field">
                <span className="field-label">
                  {copy.settings.sections.workspace.branchTemplateLabel}
                </span>
                <input
                  className="input mono"
                  value={config.branchTemplate}
                  onChange={(event) =>
                    patchConfig({ branchTemplate: event.target.value })
                  }
                />
                <span className="field-hint">
                  {copy.settings.sections.workspace.branchTemplateHint}
                </span>
              </label>
            </div>
            <div className="workspace-specimen" aria-hidden="true">
              <GitBranch size={15} />
              <span className="mono">
                {config.branchTemplate
                  .replace('{type}', 'feat')
                  .replace('{project}', 'checkout-web')
                  .replace('{task}', 'tax-guardrail')
                  .replace('{runId}', 'RUN-2481')}
              </span>
              <span>{config.worktreeRoot}/RUN-2481</span>
            </div>
          </section>

          <section
            className="settings-section"
            id="settings-approvals"
            aria-labelledby="settings-approvals-title"
            hidden={activeSection !== 'settings-approvals'}
          >
            <SettingsSectionHeader
              index="04"
              titleId="settings-approvals-title"
              title={copy.settings.sections.approvals.title}
              subtitle={copy.settings.sections.approvals.subtitle}
            />
            <div className="trigger-grid">
              {triggerSequence.map((trigger, index) => (
                <PolicySwitch
                  key={trigger}
                  index={String(index + 1).padStart(2, '0')}
                  title={triggerCopy[trigger].label}
                  description={triggerCopy[trigger].description}
                  checked={config.approvalTriggers[trigger]}
                  onChange={(checked) =>
                    patchConfig({
                      approvalTriggers: {
                        ...config.approvalTriggers,
                        [trigger]: checked,
                      },
                    })
                  }
                />
              ))}
            </div>
          </section>

          <section
            className="settings-section"
            id="settings-preferences"
            aria-labelledby="settings-preferences-title"
            hidden={activeSection !== 'settings-preferences'}
          >
            <SettingsSectionHeader
              index="05"
              titleId="settings-preferences-title"
              title={copy.settings.sections.preferences.title}
              subtitle={copy.settings.sections.preferences.subtitle}
            />

            <div className="preference-grid">
              <div className="preference-block preference-block--wide">
                <div className="preference-copy">
                  <span className="field-label">
                    {copy.settings.sections.preferences.languageLabel}
                  </span>
                  <p>{copy.settings.sections.preferences.languageDesc}</p>
                </div>
                <div
                  className="segmented settings-language-switch"
                  role="group"
                  aria-label={copy.settings.sections.preferences.languageLabel}
                >
                  <button
                    type="button"
                    className={locale === 'zh' ? 'is-active' : ''}
                    aria-pressed={locale === 'zh'}
                    onClick={() => onLocaleChange('zh')}
                  >
                    {copy.meta.localeOptionZh}
                  </button>
                  <button
                    type="button"
                    className={locale === 'en' ? 'is-active' : ''}
                    aria-pressed={locale === 'en'}
                    onClick={() => onLocaleChange('en')}
                  >
                    {copy.meta.localeOptionEn}
                  </button>
                </div>
              </div>

              <div className="preference-block">
                <div className="preference-copy">
                  <span className="field-label">
                    {copy.settings.sections.preferences.densityLabel}
                  </span>
                </div>
                <div
                  className="segmented"
                  role="group"
                  aria-label={copy.settings.sections.preferences.densityLabel}
                >
                  {(
                    [
                      ['comfortable', copy.settings.sections.preferences.densityComfortable],
                      ['compact', copy.settings.sections.preferences.densityCompact],
                    ] as Array<[DensityMode, string]>
                  ).map(([density, label]) => (
                    <button
                      key={density}
                      type="button"
                      className={config.density === density ? 'is-active' : ''}
                      aria-pressed={config.density === density}
                      onClick={() => patchConfig({ density })}
                    >
                      {label}
                    </button>
                  ))}
                </div>
              </div>

              <div className="preference-block">
                <div className="preference-copy">
                  <span className="field-label">
                    {copy.settings.sections.preferences.motionLabel}
                  </span>
                </div>
                <div
                  className="segmented"
                  role="group"
                  aria-label={copy.settings.sections.preferences.motionLabel}
                >
                  {(
                    [
                      ['full', copy.settings.sections.preferences.motionFull],
                      ['reduced', copy.settings.sections.preferences.motionReduced],
                    ] as Array<[MotionMode, string]>
                  ).map(([motion, label]) => (
                    <button
                      key={motion}
                      type="button"
                      className={config.motionMode === motion ? 'is-active' : ''}
                      aria-pressed={config.motionMode === motion}
                      onClick={() => patchConfig({ motionMode: motion })}
                    >
                      {label}
                    </button>
                  ))}
                </div>
              </div>
            </div>
          </section>

          <section
            className="settings-section"
            id="settings-routing"
            aria-labelledby="settings-routing-title"
            hidden={activeSection !== 'settings-routing'}
          >
            <SettingsSectionHeader
              index="06"
              titleId="settings-routing-title"
              title={t('项目路由矩阵', 'Project routing matrix')}
              subtitle={t(
                '逐仓库限制可接入的执行引擎，并决定是否强制自动异构交叉审查。每行至少保留一个允许引擎。',
                'Restrict execution engines per repository and decide whether heterogeneous cross-review is automatic. Every row keeps at least one allowed engine.',
              )}
              action={
                <span className="chip">
                  <Network size={12} aria-hidden="true" />
                  {t(
                    `${projects.length} 个仓库路由`,
                    `${projects.length} routed repositories`,
                  )}
                </span>
              }
            />

            {projects.length === 0 ? (
              <div className="empty-state">
                <strong>{t('尚未注册项目仓库', 'No repositories registered')}</strong>
                <p>
                  {t(
                    '注册项目后，可在此为每个仓库分配允许的执行引擎。',
                    'Register a repository to assign its allowed execution engines here.',
                  )}
                </p>
              </div>
            ) : (
              <div className="settings-routing-scroll">
                <div
                  className="settings-routing-matrix"
                  role="table"
                  aria-label={t('项目执行引擎路由矩阵', 'Project harness routing matrix')}
                >
                  <div className="settings-routing-head" role="row">
                    <span role="columnheader">
                      {t('仓库 / 写锁', 'Repository / writer')}
                    </span>
                    {harnessSequence.map((harness) => (
                      <span role="columnheader" key={harness}>
                        {harness}
                      </span>
                    ))}
                    <span role="columnheader">{copy.projects.autoCrossReview}</span>
                  </div>

                  {projects.map((project) => (
                    <div className="settings-routing-row" role="row" key={project.id}>
                      <div className="settings-routing-project" role="rowheader">
                        <span className="project-code">{project.code}</span>
                        <span className="settings-routing-project-copy">
                          <strong>{pick(locale, project.name, project.nameEn)}</strong>
                          <span className="mono">
                            {project.path} · {project.branch}
                          </span>
                          <span
                            className={`settings-routing-lock ${
                              project.writerLock ? 'is-locked' : ''
                            }`}
                          >
                            <LockKeyhole size={11} aria-hidden="true" />
                            {project.writerLock
                              ? t(
                                  `写锁 ${project.writerLock}`,
                                  `Locked · ${project.writerLock}`,
                                )
                              : copy.projects.writerLockFree}
                          </span>
                        </span>
                      </div>

                      {harnessSequence.map((harness) => {
                        const allowed = project.allowedHarnesses.includes(harness)
                        const lastAllowed =
                          allowed && project.allowedHarnesses.length === 1
                        return (
                          <div className="settings-routing-cell" role="cell" key={harness}>
                            <button
                              type="button"
                              className={`routing-engine-toggle ${
                                allowed ? 'is-on' : ''
                              }`}
                              aria-pressed={allowed}
                              disabled={lastAllowed}
                              data-tooltip={
                                lastAllowed
                                  ? t(
                                      '每个仓库至少保留一个允许引擎',
                                      'Keep at least one allowed engine per repository',
                                    )
                                  : undefined
                              }
                              data-tooltip-align="end"
                              aria-label={`${project.code} ${harness} ${
                                allowed
                                  ? t('允许', 'allowed')
                                  : t('未允许', 'not allowed')
                              }`}
                              onClick={() =>
                                toggleProjectHarness(project.id, harness)
                              }
                            >
                              {allowed ? (
                                <Check size={13} aria-hidden="true" />
                              ) : null}
                              <span>{allowed ? t('允许', 'Allowed') : t('关闭', 'Off')}</span>
                            </button>
                          </div>
                        )
                      })}

                      <div className="settings-routing-cell" role="cell">
                        <div className="settings-routing-review">
                          <Switch
                            checked={project.autoCrossReview}
                            label={`${project.code} ${copy.projects.autoCrossReview}`}
                            onChange={() => toggleAutoCrossReview(project.id)}
                          />
                          <span>
                            {project.autoCrossReview
                              ? copy.projects.enabled
                              : copy.projects.disabled}
                          </span>
                        </div>
                      </div>
                    </div>
                  ))}
                </div>
              </div>
            )}
          </section>
        </div>
      </div>

      <div className="settings-savebar" role="region" aria-label={t('配置操作', 'Configuration actions')}>
        <div className="settings-savebar-copy">
          <span className="settings-save-state" aria-live="polite">
            {saved ? (
              <>
                <Check size={14} aria-hidden="true" />
                {t('已保存并生效', 'Saved and applied')}
              </>
            ) : (
              <>
                <Radio size={14} aria-hidden="true" />
                {t('保存后写入后端', 'Written to backend on save')}
              </>
            )}
          </span>
          <p>
            {t(
              '保存会写入本机后端 SQLite，并即时影响引擎探针、写锁与后续派发。',
              'Saving writes to the local backend SQLite and immediately affects probes, writer locks, and future dispatches.',
            )}
          </p>
        </div>
        <div className="settings-savebar-actions">
          <button
            type="button"
            className="button button--ghost"
            onClick={handleReset}
          >
            <RotateCcw size={15} aria-hidden="true" />
            {copy.actions.resetConfig}
          </button>
          <button
            type="button"
            className={`button button--primary settings-save-button ${
              saved ? 'is-saved' : ''
            }`}
            onClick={handleSave}
          >
            {saved ? (
              <Check size={15} aria-hidden="true" />
            ) : (
              <Save size={15} aria-hidden="true" />
            )}
            {saved ? t('已保存', 'Saved') : copy.actions.saveConfig}
          </button>
        </div>
      </div>
    </div>
  )
}

function SettingsSectionHeader({
  index,
  titleId,
  title,
  subtitle,
  action,
}: {
  index: string
  titleId: string
  title: string
  subtitle: string
  action?: ReactNode
}) {
  return (
    <header className="settings-section-head">
      <span className="settings-section-number mono" aria-hidden="true">
        {index}
      </span>
      <div className="settings-section-heading">
        <h2 id={titleId}>{title}</h2>
        <p>{subtitle}</p>
      </div>
      {action ? <div className="settings-section-action">{action}</div> : null}
    </header>
  )
}

function Switch({
  checked,
  label,
  onChange,
}: {
  checked: boolean
  label: string
  onChange: (checked: boolean) => void
}) {
  return (
    <button
      type="button"
      role="switch"
      aria-checked={checked}
      aria-label={label}
      className={`toggle ${checked ? 'is-on' : ''}`}
      onClick={() => onChange(!checked)}
    />
  )
}

function NumberField({
  label,
  value,
  min,
  onChange,
}: {
  label: string
  value: number
  min: number
  onChange: (value: number) => void
}) {
  return (
    <div className="field harness-number-field">
      <span className="field-label">{label}</span>
      <NumberStepper label={label} value={value} min={min} onChange={onChange} />
    </div>
  )
}

function PolicySwitch({
  title,
  description,
  hint,
  checked,
  onChange,
  index,
}: {
  title: string
  description: string
  hint?: string
  checked: boolean
  onChange: (checked: boolean) => void
  index?: string
}) {
  return (
    <div className="policy-switch">
      {index ? (
        <span className="policy-switch-index mono" aria-hidden="true">
          {index}
        </span>
      ) : (
        <span className="policy-switch-glyph" aria-hidden="true">
          <Workflow size={14} />
        </span>
      )}
      <div className="policy-switch-copy">
        <strong>{title}</strong>
        <p>{description}</p>
        {hint ? <span>{hint}</span> : null}
      </div>
      <Switch
        checked={checked}
        label={title}
        onChange={onChange}
      />
    </div>
  )
}
