import { useCallback, useEffect, useState } from 'react'
import {
  BookOpen,
  Bot,
  CalendarClock,
  Check,
  CircleAlert,
  Download,
  Folder,
  Globe,
  Loader2,
  RefreshCw,
  Server,
  Terminal,
} from 'lucide-react'
import {
  detectOrcaImport,
  importFromOrca,
  newClientKey,
  type OrcaImportAutomationCandidate,
  type OrcaImportDetection,
  type OrcaImportMcpServerCandidate,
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

function mcpHint(server: OrcaImportMcpServerCandidate): string {
  if (server.credentialRef) {
    if (server.envReady) {
      return `凭据环境变量已就绪（${server.keyEnvName ?? 'env'}）；导入时默认停用。`
    }
    return `来源使用环境变量引用 ${server.sourceEnvVar ?? 'env'}；导入时默认停用，请设置 ${server.keyEnvName ?? 'MATRIX_STUDIO_KEY_<NAME>'} 并重启应用后手动启用。`
  }
  if (server.hasRedactedSecrets) {
    return '来源的环境变量或请求头值不会复制；导入时默认停用，请手动配置凭据并核对后启用、探测工具。'
  }
  return '导入时默认停用；请核对命令或地址后手动启用并探测工具。'
}

function mcpTransportLabel(server: OrcaImportMcpServerCandidate): string {
  if (server.transport === 'stdio') return 'stdio'
  if (server.transport === 'http') return 'http'
  return '传输未支持'
}

function automationScheduleLabel(automation: OrcaImportAutomationCandidate): string {
  if (!automation.schedule) return '调度未支持'
  const at = automation.at ?? ''
  if (automation.schedule === 'daily') return `每日 ${at}`
  if (automation.schedule === 'weekdays') return `工作日 ${at}`
  if (automation.schedule === 'hourly') return `每小时第 ${at.slice(3) || '00'} 分`
  const days = ['周日', '周一', '周二', '周三', '周四', '周五', '周六']
  return `每${days[automation.weekday ?? 0] ?? '周'} ${at}`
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

function resultKindLabel(kind: OrcaImportResultItem['kind']): string {
  switch (kind) {
    case 'project':
      return '项目'
    case 'provider':
      return '供应商'
    case 'mcp_server':
      return 'MCP 服务'
    case 'ssh_host':
      return 'SSH 主机'
    case 'skill':
      return '技能'
    case 'bot':
      return 'Bot'
    case 'automation':
      return '自动化'
    default:
      return '配置'
  }
}

function toggleInSet(previous: Set<string>, id: string): Set<string> {
  const next = new Set(previous)
  if (next.has(id)) next.delete(id)
  else next.add(id)
  return next
}

export function OrcaImportSettings() {
  const actions = useStudioActions()
  const [detection, setDetection] = useState<OrcaImportDetection | null>(null)
  const [loading, setLoading] = useState(true)
  const [loadError, setLoadError] = useState('')
  const [selectedProjects, setSelectedProjects] = useState<Set<string>>(new Set())
  const [selectedProviders, setSelectedProviders] = useState<Set<string>>(new Set())
  const [selectedMcpServers, setSelectedMcpServers] = useState<Set<string>>(new Set())
  const [selectedSshHosts, setSelectedSshHosts] = useState<Set<string>>(new Set())
  const [selectedSkills, setSelectedSkills] = useState<Set<string>>(new Set())
  const [selectedBots, setSelectedBots] = useState<Set<string>>(new Set())
  const [selectedAutomations, setSelectedAutomations] = useState<Set<string>>(new Set())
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
      setSelectedMcpServers(
        new Set((next.mcpServers ?? []).filter((item) => item.eligible).map((item) => item.id)),
      )
      setSelectedSshHosts(
        new Set((next.sshHosts ?? []).filter((item) => item.eligible).map((item) => item.id)),
      )
      setSelectedSkills(
        new Set((next.skills ?? []).filter((item) => item.eligible).map((item) => item.id)),
      )
      setSelectedBots(
        new Set((next.bots ?? []).filter((item) => item.eligible).map((item) => item.id)),
      )
      setSelectedAutomations(
        new Set(
          (next.automations ?? []).filter((item) => item.eligible).map((item) => item.id),
        ),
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
    setSelectedProjects((previous) => toggleInSet(previous, id))
  }

  const toggleProvider = (id: string) => {
    setSelectedProviders((previous) => toggleInSet(previous, id))
  }

  const toggleMcpServer = (id: string) => {
    setSelectedMcpServers((previous) => toggleInSet(previous, id))
  }

  const toggleSshHost = (id: string) => {
    setSelectedSshHosts((previous) => toggleInSet(previous, id))
  }

  const toggleSkill = (id: string) => {
    setSelectedSkills((previous) => toggleInSet(previous, id))
  }

  const toggleBot = (id: string) => {
    setSelectedBots((previous) => toggleInSet(previous, id))
  }

  const toggleAutomation = (id: string) => {
    setSelectedAutomations((previous) => toggleInSet(previous, id))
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
    const mcpServers = (detection.mcpServers ?? [])
      .filter((item) => selectedMcpServers.has(item.id) && item.eligible)
      .map((item) => ({ id: item.id }))
    const sshHosts = (detection.sshHosts ?? [])
      .filter((item) => selectedSshHosts.has(item.id) && item.eligible)
      .map((item) => ({ id: item.id }))
    const skills = (detection.skills ?? [])
      .filter((item) => selectedSkills.has(item.id) && item.eligible)
      .map((item) => ({ id: item.id }))
    const bots = (detection.bots ?? [])
      .filter((item) => selectedBots.has(item.id) && item.eligible)
      .map((item) => ({ id: item.id }))
    const automations = (detection.automations ?? [])
      .filter((item) => selectedAutomations.has(item.id) && item.eligible)
      .map((item) => ({ id: item.id }))
    if (
      projects.length === 0 &&
      providers.length === 0 &&
      mcpServers.length === 0 &&
      sshHosts.length === 0 &&
      skills.length === 0 &&
      bots.length === 0 &&
      automations.length === 0
    ) {
      return
    }
    setBusy(true)
    setImportError('')
    setResults([])
    try {
      const response = await importFromOrca(
        { projects, providers, mcpServers, sshHosts, skills, bots, automations },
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
  const mcpCandidates = detection?.mcpServers ?? []
  const sshCandidates = detection?.sshHosts ?? []
  const skillCandidates = detection?.skills ?? []
  const botCandidates = detection?.bots ?? []
  const automationCandidates = detection?.automations ?? []
  const eligibleMcp = mcpCandidates.filter((item) => item.eligible).length
  const eligibleSsh = sshCandidates.filter((item) => item.eligible).length
  const eligibleSkills = skillCandidates.filter((item) => item.eligible).length
  const eligibleBots = botCandidates.filter((item) => item.eligible).length
  const eligibleAutomations = automationCandidates.filter((item) => item.eligible).length
  const selectedCount =
    selectedProjects.size +
    selectedProviders.size +
    selectedMcpServers.size +
    selectedSshHosts.size +
    selectedSkills.size +
    selectedBots.size +
    selectedAutomations.size
  const profileSources = detection?.sources.orcaProfiles ?? []
  const configSources = detection?.sources.opencodeConfigs ?? []
  const skillSources = detection?.skillSources ?? []

  return (
    <PrefSection title="从 Orca 导入">
      <div className="studio-orca-import">
        <p className="studio-orca-import__hint">
          只读扫描本机 Orca 的项目、SSH 目标、Bot、技能、自动化，以及 OpenCode
          的自定义供应商与 MCP 服务；勾选后导入 Matrix Agent。不会修改 Orca，也不会复制明文密钥、请求头或环境变量值；MCP
          服务、Bot 与自动化导入后默认停用，请核对后再按需启用。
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
                    ? `发现 ${eligibleProjects} 个可导入项目、${eligibleProviders} 个可导入供应商、${eligibleMcp} 个 MCP 服务、${eligibleSsh} 台 SSH 主机、${eligibleSkills} 个技能、${eligibleBots} 个 Bot、${eligibleAutomations} 个自动化`
                    : '未检测到本机 Orca 配置'}
                </b>
                <small>
                  {profileSources.length > 0 ||
                  configSources.length > 0 ||
                  skillSources.length > 0
                    ? `已扫描 ${profileSources.length} 个 Orca profile、${configSources.length} 个 OpenCode 配置文件与 ${skillSources.length} 个技能目录。`
                    : '已查找 Orca 的 profile-state.db、技能目录与 OpenCode 的 opencode.json/opencode.jsonc；未找到可读取文件。'}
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
                      ? `（${source.projectCount} 个项目、${source.sshTargetCount ?? 0} 个 SSH 目标、${source.botCount ?? 0} 个 Bot、${source.automationCount ?? 0} 个自动化）`
                      : `（${source.error ?? '不可读取'}）`}
                  </li>
                ))}
                {configSources.map((source) => (
                  <li key={`config:${source.path}`}>
                    OpenCode 配置：{source.path}
                    {source.readable
                      ? `（${source.providerCount} 个供应商、${source.mcpServerCount ?? 0} 个 MCP 服务）`
                      : `（${source.error ?? '不可读取'}）`}
                  </li>
                ))}
                {skillSources.map((source) => (
                  <li key={`skills:${source.path}`}>
                    Orca 技能目录：{source.path}
                    {source.readable
                      ? `（${source.skillCount} 个技能）`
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

            {mcpCandidates.length > 0 ? (
              <div className="studio-orca-import__section">
                <div className="between">
                  <h4>MCP 服务</h4>
                  <small>
                    {eligibleMcp} 个可导入 / 共 {mcpCandidates.length} 个
                  </small>
                </div>
                <div className="studio-orca-import__list" aria-label="Orca MCP 服务候选">
                  {mcpCandidates.map((server) => {
                    const selected = selectedMcpServers.has(server.id)
                    const endpoint =
                      server.transport === 'stdio'
                        ? [server.command ?? '', ...server.args].join(' ').trim() ||
                          '缺少启动命令'
                        : server.url ?? '缺少服务地址'
                    return (
                      <div
                        key={server.id}
                        className={`studio-orca-import__item${server.eligible ? '' : ' is-disabled'}`}
                        data-orca-mcp={server.sourceKey}
                        data-orca-id={server.id}
                      >
                        <input
                          type="checkbox"
                          aria-label={`导入 MCP 服务 ${server.name}`}
                          checked={selected}
                          disabled={!server.eligible || busy}
                          onChange={() => toggleMcpServer(server.id)}
                        />
                        <Server size={15} aria-hidden="true" className="studio-orca-import__icon" />
                        <div className="stack flex">
                          <b>
                            {server.name}
                            <Pill tone={server.supported ? 'info' : 'warn'}>
                              {mcpTransportLabel(server)}
                            </Pill>
                            <Pill tone="muted">默认停用</Pill>
                            {server.existingServerId ? <Pill tone="muted">已存在</Pill> : null}
                          </b>
                          <small title={endpoint}>{endpoint}</small>
                          <small className={server.requiresEnvSetup ? 'warn' : ''}>
                            {mcpHint(server)}
                          </small>
                          {server.reason ? (
                            <small className={server.existingServerId ? '' : 'warn'}>
                              {server.reason}
                            </small>
                          ) : null}
                        </div>
                      </div>
                    )
                  })}
                </div>
              </div>
            ) : null}

            {sshCandidates.length > 0 ? (
              <div className="studio-orca-import__section">
                <div className="between">
                  <h4>SSH 主机</h4>
                  <small>
                    {eligibleSsh} 个可导入 / 共 {sshCandidates.length} 个
                  </small>
                </div>
                <div className="studio-orca-import__list" aria-label="Orca SSH 主机候选">
                  {sshCandidates.map((host) => {
                    const selected = selectedSshHosts.has(host.id)
                    return (
                      <div
                        key={host.id}
                        className={`studio-orca-import__item${host.eligible ? '' : ' is-disabled'}`}
                        data-orca-ssh={host.id}
                        data-orca-id={host.id}
                      >
                        <input
                          type="checkbox"
                          aria-label={`导入 SSH 主机 ${host.name}`}
                          checked={selected}
                          disabled={!host.eligible || busy}
                          onChange={() => toggleSshHost(host.id)}
                        />
                        <Terminal size={15} aria-hidden="true" className="studio-orca-import__icon" />
                        <div className="stack flex">
                          <b>
                            {host.name}
                            <Pill tone="info">
                              {host.auth === 'key' ? '私钥认证' : 'ssh-agent'}
                            </Pill>
                            {host.existingHostId ? <Pill tone="muted">已存在</Pill> : null}
                          </b>
                          <small>
                            {host.user || '?'}@{host.address || '?'}:{host.port}
                          </small>
                          {host.auth === 'key' && host.identityFile ? (
                            <small title={host.identityFile}>{host.identityFile}</small>
                          ) : null}
                          {host.reason ? (
                            <small className={host.existingHostId ? '' : 'warn'}>
                              {host.reason}
                            </small>
                          ) : null}
                        </div>
                      </div>
                    )
                  })}
                </div>
              </div>
            ) : null}

            {skillCandidates.length > 0 ? (
              <div className="studio-orca-import__section">
                <div className="between">
                  <h4>技能</h4>
                  <small>
                    {eligibleSkills} 个可导入 / 共 {skillCandidates.length} 个
                  </small>
                </div>
                <div className="studio-orca-import__list" aria-label="Orca 技能候选">
                  {skillCandidates.map((skill) => {
                    const selected = selectedSkills.has(skill.id)
                    return (
                      <div
                        key={skill.id}
                        className={`studio-orca-import__item${skill.eligible ? '' : ' is-disabled'}`}
                        data-orca-skill={skill.key ?? skill.id}
                        data-orca-id={skill.id}
                      >
                        <input
                          type="checkbox"
                          aria-label={`导入技能 ${skill.name}`}
                          checked={selected}
                          disabled={!skill.eligible || busy}
                          onChange={() => toggleSkill(skill.id)}
                        />
                        <BookOpen size={15} aria-hidden="true" className="studio-orca-import__icon" />
                        <div className="stack flex">
                          <b>
                            {skill.name}
                            <Pill tone={skill.key ? 'info' : 'warn'}>
                              {skill.key ?? '格式无效'}
                            </Pill>
                            {skill.existingSkillId ? <Pill tone="muted">已存在</Pill> : null}
                          </b>
                          <small>
                            {skill.sourceKind === 'bot'
                              ? `Bot ${skill.botId ?? ''} 关联技能`
                              : '全局技能'}
                            {skill.description ? ` · ${skill.description}` : ''}
                          </small>
                          {skill.reason ? (
                            <small className={skill.existingSkillId ? '' : 'warn'}>
                              {skill.reason}
                            </small>
                          ) : null}
                        </div>
                      </div>
                    )
                  })}
                </div>
              </div>
            ) : null}

            {botCandidates.length > 0 ? (
              <div className="studio-orca-import__section">
                <div className="between">
                  <h4>Bot</h4>
                  <small>
                    {eligibleBots} 个可导入 / 共 {botCandidates.length} 个
                  </small>
                </div>
                <div className="studio-orca-import__list" aria-label="Orca Bot 候选">
                  {botCandidates.map((bot) => {
                    const selected = selectedBots.has(bot.id)
                    return (
                      <div
                        key={bot.id}
                        className={`studio-orca-import__item${bot.eligible ? '' : ' is-disabled'}`}
                        data-orca-bot={bot.id}
                        data-orca-id={bot.id}
                      >
                        <input
                          type="checkbox"
                          aria-label={`导入 Bot ${bot.name}`}
                          checked={selected}
                          disabled={!bot.eligible || busy}
                          onChange={() => toggleBot(bot.id)}
                        />
                        <Bot size={15} aria-hidden="true" className="studio-orca-import__icon" />
                        <div className="stack flex">
                          <b>
                            {bot.name}
                            {bot.agent ? <Pill tone="info">{bot.agent}</Pill> : null}
                            <Pill tone="muted">默认停用</Pill>
                            {bot.existingBotId ? <Pill tone="muted">已存在</Pill> : null}
                          </b>
                          <small>{bot.bio}</small>
                          {bot.reason ? (
                            <small className={bot.existingBotId ? '' : 'warn'}>
                              {bot.reason}
                            </small>
                          ) : null}
                        </div>
                      </div>
                    )
                  })}
                </div>
              </div>
            ) : null}

            {automationCandidates.length > 0 ? (
              <div className="studio-orca-import__section">
                <div className="between">
                  <h4>自动化</h4>
                  <small>
                    {eligibleAutomations} 个可导入 / 共 {automationCandidates.length} 个
                  </small>
                </div>
                <div className="studio-orca-import__list" aria-label="Orca 自动化候选">
                  {automationCandidates.map((automation) => {
                    const selected = selectedAutomations.has(automation.id)
                    return (
                      <div
                        key={automation.id}
                        className={`studio-orca-import__item${automation.eligible ? '' : ' is-disabled'}`}
                        data-orca-automation={automation.id}
                        data-orca-id={automation.id}
                      >
                        <input
                          type="checkbox"
                          aria-label={`导入自动化 ${automation.name}`}
                          checked={selected}
                          disabled={!automation.eligible || busy}
                          onChange={() => toggleAutomation(automation.id)}
                        />
                        <CalendarClock
                          size={15}
                          aria-hidden="true"
                          className="studio-orca-import__icon"
                        />
                        <div className="stack flex">
                          <b>
                            {automation.name}
                            <Pill tone={automation.schedule ? 'info' : 'warn'}>
                              {automationScheduleLabel(automation)}
                            </Pill>
                            <Pill tone="muted">默认停用</Pill>
                            {automation.existingAutomationId ? (
                              <Pill tone="muted">已存在</Pill>
                            ) : null}
                          </b>
                          <small>
                            Bot：{automation.ownerName ?? '未映射'}
                            {automation.agentId ? `（agentId: ${automation.agentId}）` : ''} · 项目：
                            {automation.projectName ?? automation.projectPath ?? '未映射'}
                            {automation.timeZone ? ` · 时区：${automation.timeZone}` : ''}
                          </small>
                          {automation.precheckCommand ? (
                            <small title={automation.precheckCommand}>
                              预检：{automation.precheckCommand}
                            </small>
                          ) : null}
                          {automation.reason ? (
                            <small className={automation.existingAutomationId ? '' : 'warn'}>
                              {automation.reason}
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
                          {resultKindLabel(result.kind)} · {result.name}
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
