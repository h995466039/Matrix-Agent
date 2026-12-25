import { useCallback, useEffect, useState } from 'react'
import {
  Check,
  CircleAlert,
  Download,
  Folder,
  Globe,
  Loader2,
  RefreshCw,
} from 'lucide-react'
import {
  detectOrcaImport,
  importFromOrca,
  newClientKey,
  type OrcaImportDetection,
  type OrcaImportResultItem,
} from '../../../api'
import { providerProtocolLabel } from '../../providerProtocol'
import { useStudioActions } from '../../store'
import { errorText } from '../../types'
import { ErrorLine, LoadingLine, Pill, PrefSection, type PillTone } from '../ui'

function credentialHint(provider: OrcaImportDetection['providers'][number]): string {
  const { credential } = provider
  const envPair =
    credential.keyEnvName && credential.urlEnvName
      ? `${credential.urlEnvName} 与 ${credential.keyEnvName}`
      : 'MATRIX_STUDIO_URL_<NAME> 与 MATRIX_STUDIO_KEY_<NAME>'
  if (credential.envReady) {
    return `凭据环境变量已就绪（${credential.keyEnvName ?? 'env'}）`
  }
  if (credential.kind === 'inline') {
    return `OpenCode 配置内含明文密钥，出于安全不会复制；导入后请设置 ${envPair} 并重启应用。`
  }
  if (credential.kind === 'env') {
    return `来源使用环境变量 ${credential.sourceEnvVar ?? 'env'}；导入后请设置 ${envPair} 并重启应用。`
  }
  if (credential.requiresEnvSetup) {
    return `外部供应商需要设置 ${envPair} 并重启应用。`
  }
  return '本机回环地址且来源未配置密钥，无需凭据引用。'
}

function resultTone(result: OrcaImportResultItem): PillTone {
  if (result.status === 'imported') {
    return result.credentialState === 'missing' ? 'warn' : 'ok'
  }
  return result.status === 'skipped' ? 'muted' : 'warn'
}

function resultLabel(result: OrcaImportResultItem): string {
  if (result.status === 'imported') {
    return result.credentialState === 'missing' ? '已导入，待配置凭据' : '已导入'
  }
  return result.status === 'skipped' ? '已跳过' : '失败'
}

export function OrcaImportSettings() {
  const actions = useStudioActions()
  const [detection, setDetection] = useState<OrcaImportDetection | null>(null)
  const [loading, setLoading] = useState(true)
  const [loadError, setLoadError] = useState('')
  const [selectedProjects, setSelectedProjects] = useState<Set<string>>(new Set())
  const [selectedProviders, setSelectedProviders] = useState<Set<string>>(new Set())
  const [projectCodes, setProjectCodes] = useState<Record<string, string>>({})
  const [busy, setBusy] = useState(false)
  const [importError, setImportError] = useState('')
  const [results, setResults] = useState<OrcaImportResultItem[]>([])
  const [reloadToken, setReloadToken] = useState(0)

  const load = useCallback(async (preserveResults = false) => {
    setLoading(true)
    setLoadError('')
    try {
      const next = await detectOrcaImport()
      setDetection(next)
      setSelectedProjects(
        new Set(next.projects.filter((item) => item.eligible).map((item) => item.id)),
      )
      setSelectedProviders(
        new Set(next.providers.filter((item) => item.eligible).map((item) => item.id)),
      )
      const nextCodes: Record<string, string> = {}
      for (const item of next.projects) nextCodes[item.id] = item.suggestedCode
      setProjectCodes(nextCodes)
      if (!preserveResults) setResults([])
    } catch (error) {
      setLoadError(errorText(error))
    } finally {
      setLoading(false)
    }
  }, [])

  useEffect(() => {
    void load()
  }, [load, reloadToken])

  const toggleProject = (id: string) => {
    setSelectedProjects((previous) => {
      const next = new Set(previous)
      if (next.has(id)) next.delete(id)
      else next.add(id)
      return next
    })
  }

  const toggleProvider = (id: string) => {
    setSelectedProviders((previous) => {
      const next = new Set(previous)
      if (next.has(id)) next.delete(id)
      else next.add(id)
      return next
    })
  }

  const runImport = async () => {
    if (!detection || busy) return
    const projects = detection.projects
      .filter((item) => selectedProjects.has(item.id) && item.eligible)
      .map((item) => ({
        id: item.id,
        code: (projectCodes[item.id] ?? item.suggestedCode).trim() || item.suggestedCode,
      }))
    const providers = detection.providers
      .filter((item) => selectedProviders.has(item.id) && item.eligible)
      .map((item) => ({ id: item.id }))
    if (projects.length === 0 && providers.length === 0) return
    setBusy(true)
    setImportError('')
    setResults([])
    try {
      const response = await importFromOrca(
        { projects, providers },
        newClientKey('studio-orca-import'),
      )
      const nextResults = Array.isArray(response.results) ? response.results : []
      setResults(nextResults)
      const imported = nextResults.filter((item) => item.status === 'imported').length
      const skipped = nextResults.filter((item) => item.status === 'skipped').length
      const failed = nextResults.filter((item) => item.status === 'failed').length
      actions.showToast(
        failed > 0 ? '部分 Orca 配置未导入' : 'Orca 配置导入完成',
        `已导入 ${imported} 项${skipped > 0 ? `，跳过 ${skipped} 项` : ''}${failed > 0 ? `，失败 ${failed} 项` : ''}`,
        failed > 0 ? 'warn' : 'ok',
      )
      await actions.refreshProjects()
      await actions.refreshTargets()
      await load(true)
    } catch (error) {
      const message = errorText(error)
      setImportError(message)
      actions.showToast('Orca 配置导入失败', message, 'error')
    } finally {
      setBusy(false)
    }
  }

  const eligibleProjects =
    detection?.projects.filter((item) => item.eligible).length ?? 0
  const eligibleProviders =
    detection?.providers.filter((item) => item.eligible).length ?? 0
  const selectedCount = selectedProjects.size + selectedProviders.size
  const profileSources = detection?.sources.orcaProfiles ?? []
  const configSources = detection?.sources.opencodeConfigs ?? []

  return (
    <PrefSection title="从 Orca 导入">
      <div className="studio-orca-import">
        <p className="studio-orca-import__hint">
          只读扫描本机 Orca 的项目列表和 OpenCode 自定义供应商配置，勾选后一键导入 Matrix
          Agent。不会修改 Orca，也不会读取或保存明文密钥；导入后的项目和供应商由 Matrix
          Agent 独立管理。
        </p>

        {loading ? (
          <LoadingLine label="正在扫描本机 Orca 配置…" />
        ) : loadError ? (
          <div className="studio-orca-import__error">
            <ErrorLine message={`扫描 Orca 配置失败：${loadError}`} />
            <button
              type="button"
              className="btn"
              onClick={() => setReloadToken((token) => token + 1)}
              disabled={busy}
            >
              <RefreshCw size={13} aria-hidden="true" />
              重试
            </button>
          </div>
        ) : detection ? (
          <>
            <div className="studio-orca-import__summary">
              <div className="stack flex">
                <b>
                  {detection.detected
                    ? `发现 ${eligibleProjects} 个可导入项目、${eligibleProviders} 个可导入供应商`
                    : '未检测到本机 Orca 配置'}
                </b>
                <small>
                  {profileSources.length > 0 || configSources.length > 0
                    ? `已扫描 ${profileSources.length} 个 Orca profile 与 ${configSources.length} 个 OpenCode 配置文件。`
                    : '已查找 Orca 的 profile-state.db 与 OpenCode 的 opencode.json/opencode.jsonc；未找到可读取文件。'}
                </small>
              </div>
              <button
                type="button"
                className="btn"
                onClick={() => void load(true)}
                disabled={busy}
                aria-label="重新扫描 Orca 配置"
              >
                <RefreshCw size={13} aria-hidden="true" />
                重新扫描
              </button>
            </div>

            {detection.warnings.length > 0 ? (
              <div className="cat-notice warn" role="status">
                {detection.warnings.map((warning) => (
                  <div key={warning}>{warning}</div>
                ))}
              </div>
            ) : null}

            <details className="studio-orca-import__sources">
              <summary>查看扫描来源</summary>
              <ul>
                {profileSources.map((source) => (
                  <li key={`profile:${source.path}`}>
                    Orca profile {source.profileId}：{source.path}
                    {source.readable
                      ? `（${source.projectCount} 个项目）`
                      : `（${source.error ?? '不可读取'}）`}
                  </li>
                ))}
                {configSources.map((source) => (
                  <li key={`config:${source.path}`}>
                    OpenCode 配置：{source.path}
                    {source.readable
                      ? `（${source.providerCount} 个供应商）`
                      : `（${source.error ?? '不可读取'}）`}
                  </li>
                ))}
              </ul>
            </details>

            {detection.projects.length > 0 ? (
              <div className="studio-orca-import__section">
                <div className="between">
                  <h4>项目</h4>
                  <small>
                    {eligibleProjects} 个可导入 / 共 {detection.projects.length} 个
                  </small>
                </div>
                <div className="studio-orca-import__list" aria-label="Orca 项目候选">
                  {detection.projects.map((project) => {
                    const selected = selectedProjects.has(project.id)
                    return (
                      <div
                        key={project.id}
                        className={`studio-orca-import__item${project.eligible ? '' : ' is-disabled'}`}
                        data-orca-project={project.id}
                      >
                        <input
                          type="checkbox"
                          aria-label={`导入项目 ${project.name}`}
                          checked={selected}
                          disabled={!project.eligible || busy}
                          onChange={() => toggleProject(project.id)}
                        />
                        <Folder size={15} aria-hidden="true" className="studio-orca-import__icon" />
                        <div className="stack flex">
                          <b>
                            {project.name}
                            {!selected || !project.eligible ? (
                              <Pill tone={project.eligible ? 'info' : 'muted'}>
                                {project.existingCode ?? (project.eligible ? project.suggestedCode : '不可导入')}
                              </Pill>
                            ) : null}
                          </b>
                          <small title={project.path}>
                            {project.path}
                            {project.branch ? ` · ${project.branch}` : ''}
                          </small>
                          {project.reason ? (
                            <small className={project.existingProjectId ? '' : 'warn'}>
                              {project.reason}
                            </small>
                          ) : null}
                        </div>
                        {project.eligible && selected ? (
                          <label className="studio-orca-import__code">
                            <span>code</span>
                            <input
                              aria-label={`项目 code ${project.name}`}
                              value={projectCodes[project.id] ?? project.suggestedCode}
                              maxLength={32}
                              disabled={busy}
                              spellCheck={false}
                              onChange={(event) =>
                                setProjectCodes((previous) => ({
                                  ...previous,
                                  [project.id]: event.target.value.toUpperCase(),
                                }))
                              }
                            />
                          </label>
                        ) : null}
                      </div>
                    )
                  })}
                </div>
              </div>
            ) : null}

            {detection.providers.length > 0 ? (
              <div className="studio-orca-import__section">
                <div className="between">
                  <h4>供应商</h4>
                  <small>
                    {eligibleProviders} 个可导入 / 共 {detection.providers.length} 个
                  </small>
                </div>
                <div className="studio-orca-import__list" aria-label="Orca 供应商候选">
                  {detection.providers.map((provider) => {
                    const selected = selectedProviders.has(provider.id)
                    return (
                      <div
                        key={provider.id}
                        className={`studio-orca-import__item${provider.eligible ? '' : ' is-disabled'}`}
                        data-orca-provider={provider.sourceKey}
                      >
                        <input
                          type="checkbox"
                          aria-label={`导入供应商 ${provider.name}`}
                          checked={selected}
                          disabled={!provider.eligible || busy}
                          onChange={() => toggleProvider(provider.id)}
                        />
                        <Globe size={15} aria-hidden="true" className="studio-orca-import__icon" />
                        <div className="stack flex">
                          <b>
                            {provider.name}
                            <Pill tone={provider.supported ? 'info' : 'warn'}>
                              {provider.supported
                                ? providerProtocolLabel(provider.protocol)
                                : '协议未支持'}
                            </Pill>
                            {provider.existingProviderId ? (
                              <Pill tone="muted">已存在</Pill>
                            ) : null}
                          </b>
                          <small title={provider.endpoint ?? undefined}>
                            {provider.endpoint ?? '缺少服务地址'}
                          </small>
                          <small className={provider.credential.requiresEnvSetup ? 'warn' : ''}>
                            {credentialHint(provider)}
                          </small>
                          {provider.suggestedModels.length > 0 ? (
                            <small>
                              建议模型：{provider.suggestedModels.join('、')}
                            </small>
                          ) : null}
                          {provider.reason ? (
                            <small className={provider.existingProviderId ? '' : 'warn'}>
                              {provider.reason}
                            </small>
                          ) : null}
                        </div>
                      </div>
                    )
                  })}
                </div>
              </div>
            ) : null}

            {importError ? (
              <p className="page-notice page-notice--error" role="alert">
                <CircleAlert size={14} aria-hidden="true" />
                <span>{importError}</span>
              </p>
            ) : null}

            {results.length > 0 ? (
              <div className="studio-orca-import__results" role="status">
                <h4>最近一次导入结果</h4>
                <div className="studio-orca-import__list">
                  {results.map((result) => (
                    <div
                      key={`${result.kind}:${result.id}`}
                      className="studio-orca-import__result-row"
                      data-import-status={result.status}
                    >
                      {result.status === 'imported' ? (
                        <Check size={14} aria-hidden="true" />
                      ) : (
                        <CircleAlert size={14} aria-hidden="true" />
                      )}
                      <div className="stack flex">
                        <b>
                          <Pill tone={resultTone(result)}>{resultLabel(result)}</Pill>
                          {result.kind === 'project' ? '项目' : '供应商'} · {result.name}
                          {result.code ? ` · ${result.code}` : ''}
                        </b>
                        {result.message ? <small>{result.message}</small> : null}
                      </div>
                    </div>
                  ))}
                </div>
              </div>
            ) : null}

            <div className="studio-orca-import__actions">
              <small>
                已选择 {selectedCount} 项；导入不会修改或删除 Orca 原配置。
              </small>
              <button
                type="button"
                className="btn primary"
                onClick={() => void runImport()}
                disabled={busy || selectedCount === 0 || !detection.detected}
              >
                {busy ? (
                  <Loader2 size={14} className="page-spin" aria-hidden="true" />
                ) : (
                  <Download size={14} aria-hidden="true" />
                )}
                {busy ? '正在导入…' : '导入所选配置'}
              </button>
            </div>
          </>
        ) : null}
      </div>
    </PrefSection>
  )
}

export default OrcaImportSettings
