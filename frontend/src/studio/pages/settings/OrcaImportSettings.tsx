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
  listStudioProfiles,
  newClientKey,
  updateStudioProfile,
  type OrcaImportAutomationCandidate,
  type OrcaImportDetection,
  type OrcaImportMcpServerCandidate,
  type OrcaImportResultItem,
} from '../../../api'
import { listStudioAutomations, type P1AutomationItem } from '../../../features/studio/p1/p1Api'
import { p2Api } from '../../../features/studio/p2/p2Api'
import { providerProtocolLabel } from '../../providerProtocol'
import { useStudioActions } from '../../store'
import { sshApi } from '../../tools/sshApi'
import { errorText } from '../../types'
import { ErrorLine, LoadingLine, Pill, PrefSection, pageWrite, type PillTone } from '../ui'
import { useSettingsDirtySource } from './settingsGuard'

interface FollowUpActionState {
  busy?: '' | 'enable' | 'probe' | 'sync' | 'test'
  error?: string
  success?: string
}

function pendingAutomationsForBot(
  detection: OrcaImportDetection | null,
  botName: string,
): OrcaImportAutomationCandidate[] {
  const candidates = detection?.automations ?? []
  return candidates.filter((item) => {
    if (item.eligible || item.existingAutomationId) return false
    const reason = item.reason ?? ''
    return item.ownerName === botName || reason.includes(`「${botName}」`)
  })
}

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
  if (automation.schedule === 'custom') {
    const rrule = (automation.rrule ?? '').trim()
    return rrule ? `RRULE ${rrule.length > 80 ? `${rrule.slice(0, 77)}...` : rrule}` : '自定义 RRULE'
  }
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
  const [selectionDirty, setSelectionDirty] = useState(false)
  const [busy, setBusy] = useState(false)
  useSettingsDirtySource('orca-import-selection', 'Orca 导入选择', selectionDirty)
  const [importError, setImportError] = useState('')
  const [results, setResults] = useState<OrcaImportResultItem[]>([])
  const [reloadToken, setReloadToken] = useState(0)
  const [followUp, setFollowUp] = useState<Record<string, FollowUpActionState>>({})
  const [mcpEnabled, setMcpEnabled] = useState<Record<string, boolean>>({})
  const [botEnabled, setBotEnabled] = useState<Record<string, boolean>>({})
  const [automationEnabled, setAutomationEnabled] = useState<Record<string, boolean>>({})
  const [rescanBusy, setRescanBusy] = useState(false)
  const [rescanMessage, setRescanMessage] = useState<{
    tone: 'ok' | 'error'
    text: string
  } | null>(null)

  const applyDetection = useCallback((next: OrcaImportDetection) => {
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
      new Set((next.automations ?? []).filter((item) => item.eligible).map((item) => item.id)),
    )
    const nextCodes: Record<string, string> = {}
    for (const item of next.projects) nextCodes[item.id] = item.suggestedCode
    setProjectCodes(nextCodes)
    setSelectionDirty(false)
  }, [])

  const load = useCallback(
    async (preserveResults = false) => {
      setLoading(true)
      setLoadError('')
      try {
        const next = await detectOrcaImport()
        applyDetection(next)
        if (!preserveResults) setResults([])
      } catch (error) {
        setLoadError(errorText(error))
      } finally {
        setLoading(false)
      }
    },
    [applyDetection],
  )

  useEffect(() => {
    void load()
  }, [load, reloadToken])

  const toggleProject = (id: string) => {
    setSelectionDirty(true)
    setSelectedProjects((previous) => toggleInSet(previous, id))
  }

  const toggleProvider = (id: string) => {
    setSelectionDirty(true)
    setSelectedProviders((previous) => toggleInSet(previous, id))
  }

  const toggleMcpServer = (id: string) => {
    setSelectionDirty(true)
    setSelectedMcpServers((previous) => toggleInSet(previous, id))
  }

  const toggleSshHost = (id: string) => {
    setSelectionDirty(true)
    setSelectedSshHosts((previous) => toggleInSet(previous, id))
  }

  const toggleSkill = (id: string) => {
    setSelectionDirty(true)
    setSelectedSkills((previous) => toggleInSet(previous, id))
  }

  const toggleBot = (id: string) => {
    setSelectionDirty(true)
    setSelectedBots((previous) => toggleInSet(previous, id))
  }

  const toggleAutomation = (id: string) => {
    setSelectionDirty(true)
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
    setFollowUp({})
    setMcpEnabled({})
    setBotEnabled({})
    setAutomationEnabled({})
    setRescanMessage(null)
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

  const updateFollowUp = (key: string, patch: Partial<FollowUpActionState>) => {
    setFollowUp((previous) => ({
      ...previous,
      [key]: { ...previous[key], ...patch },
    }))
  }

  const refreshDetection = async (): Promise<OrcaImportDetection | null> => {
    try {
      const next = await detectOrcaImport()
      applyDetection(next)
      setLoadError('')
      return next
    } catch (error) {
      actions.showToast('重新扫描 Orca 配置失败', errorText(error), 'error')
      return null
    }
  }

  const rescanFollowUp = async () => {
    if (rescanBusy) return
    setRescanBusy(true)
    setRescanMessage(null)
    try {
      const next = await detectOrcaImport()
      applyDetection(next)
      setLoadError('')
      const eligibleCount =
        next.projects.filter((item) => item.eligible).length +
        next.providers.filter((item) => item.eligible).length +
        (next.mcpServers ?? []).filter((item) => item.eligible).length +
        (next.sshHosts ?? []).filter((item) => item.eligible).length +
        (next.skills ?? []).filter((item) => item.eligible).length +
        (next.bots ?? []).filter((item) => item.eligible).length +
        (next.automations ?? []).filter((item) => item.eligible).length
      setRescanMessage({
        tone: 'ok',
        text: `已重新扫描 Orca 配置：当前有 ${eligibleCount} 项可导入候选。`,
      })
      actions.showToast('Orca 配置已重新扫描', `当前有 ${eligibleCount} 项可导入候选。`, 'ok')
    } catch (error) {
      const message = errorText(error)
      setRescanMessage({ tone: 'error', text: `重新扫描失败：${message}` })
      actions.showToast('重新扫描 Orca 配置失败', message, 'error')
    } finally {
      setRescanBusy(false)
    }
  }

  const enableMcpServer = async (result: OrcaImportResultItem) => {
    const serverId = result.mcpServerId
    if (!serverId) return
    const key = `mcp:${serverId}`
    if (followUp[key]?.busy) return
    updateFollowUp(key, { busy: 'enable', error: '', success: '' })
    try {
      const listed = await p2Api.listMcpServers('')
      const server = (listed.items ?? []).find((item) => item.id === serverId)
      if (!server) throw new Error('未找到已导入的 MCP 服务，可能已被删除。')
      let updated = server
      if (!server.enabled) {
        const patched = await p2Api.patchMcpServer(server.id, {
          expectedVersion: server.version,
          enabled: true,
        })
        updated = patched.item
      }
      await refreshDetection()
      setMcpEnabled((previous) => ({ ...previous, [serverId]: true }))
      updateFollowUp(key, {
        busy: '',
        error: '',
        success: `已启用 MCP 服务（v${updated.version}）；请继续探测或同步工具，并核对工具授权。`,
      })
      actions.showToast('MCP 服务已启用', result.name, 'ok')
    } catch (error) {
      const message = errorText(error)
      updateFollowUp(key, { busy: '', error: message, success: '' })
      actions.showToast('启用 MCP 服务失败', message, 'error')
      await refreshDetection()
    }
  }

  const refreshMcpTools = async (result: OrcaImportResultItem, mode: 'probe' | 'sync') => {
    const serverId = result.mcpServerId
    if (!serverId) return
    const key = `mcp:${serverId}`
    if (followUp[key]?.busy) return
    updateFollowUp(key, { busy: mode, error: '', success: '' })
    try {
      const listed = await p2Api.listMcpServers('')
      const server = (listed.items ?? []).find((item) => item.id === serverId)
      if (!server) throw new Error('未找到已导入的 MCP 服务，可能已被删除。')
      if (!server.enabled) throw new Error('请先启用 MCP 服务，再探测或同步工具。')
      const data =
        mode === 'probe'
          ? await p2Api.probeMcpServer(server.id, server.version)
          : await p2Api.syncMcpServer(server.id, server.version)
      const toolCount = Array.isArray(data.tools) ? data.tools.length : 0
      await refreshDetection()
      updateFollowUp(key, {
        busy: '',
        error: '',
        success: `${mode === 'probe' ? '探测' : '同步'}完成（${data.state}）：${toolCount} 个工具，工具修订 ${data.toolsRevision}${data.reason ? ` · ${data.reason}` : ''}。`,
      })
      actions.showToast(
        mode === 'probe' ? 'MCP 工具探测完成' : 'MCP 工具同步完成',
        `${result.name} · ${toolCount} 个工具`,
        data.state === 'ok' ? 'ok' : 'warn',
      )
    } catch (error) {
      const message = errorText(error)
      updateFollowUp(key, { busy: '', error: message, success: '' })
      actions.showToast(mode === 'probe' ? 'MCP 工具探测失败' : 'MCP 工具同步失败', message, 'error')
      await refreshDetection()
    }
  }

  const enableBot = async (result: OrcaImportResultItem) => {
    const botId = result.botId
    if (!botId) return
    const key = `bot:${botId}`
    if (followUp[key]?.busy) return
    updateFollowUp(key, { busy: 'enable', error: '', success: '' })
    try {
      const listed = await listStudioProfiles({ kind: 'bot' })
      const profile = (listed.items ?? []).find((item) => item.id === botId)
      if (!profile) throw new Error('未找到已导入的 Bot 档案，可能已被删除。')
      let updated = profile
      if (!profile.enabled) {
        const response = await updateStudioProfile(profile.id, {
          expectedVersion: profile.version,
          enabled: true,
        })
        updated = response.item
      }
      await actions.refreshTargets()
      const next = await refreshDetection()
      let successMessage = `已启用 Bot（v${updated.version}）；已自动重新扫描 Orca 配置。`
      if (next) {
        const eligibleAutomationsForBot = (next.automations ?? []).filter(
          (item) =>
            item.eligible &&
            (item.ownerId === botId || item.ownerName === result.name),
        )
        if (eligibleAutomationsForBot.length > 0) {
          successMessage = `已启用 Bot（v${updated.version}）；已自动重新扫描，${eligibleAutomationsForBot.length} 个关联自动化现可导入并已勾选，请点击“导入所选配置”。`
        }
      }
      setBotEnabled((previous) => ({ ...previous, [botId]: true }))
      updateFollowUp(key, { busy: '', error: '', success: successMessage })
      actions.showToast('Bot 已启用', result.name, 'ok')
    } catch (error) {
      const message = errorText(error)
      updateFollowUp(key, { busy: '', error: message, success: '' })
      actions.showToast('启用 Bot 失败', message, 'error')
      await refreshDetection()
    }
  }

  const enableAutomation = async (result: OrcaImportResultItem) => {
    const automationId = result.automationId
    if (!automationId) return
    const key = `automation:${automationId}`
    if (followUp[key]?.busy) return
    updateFollowUp(key, { busy: 'enable', error: '', success: '' })
    try {
      const listed = await listStudioAutomations()
      const current = (listed.items ?? []).find((item) => item.id === automationId)
      if (!current) throw new Error('未找到已导入的自动化，可能已被删除。')
      let updated = current
      if (!current.enabled) {
        const response = await pageWrite<{ item: P1AutomationItem }>(
          'PATCH',
          `/studio/automations/${encodeURIComponent(current.id)}`,
          { expectedVersion: current.version, enabled: true },
        )
        updated = response.item
      }
      await refreshDetection()
      setAutomationEnabled((previous) => ({ ...previous, [automationId]: true }))
      updateFollowUp(key, {
        busy: '',
        error: '',
        success: `已启用自动化（v${updated.version}）；请核对关联 Bot、项目与触发时间。`,
      })
      actions.showToast('自动化已启用', result.name, 'ok')
    } catch (error) {
      const message = errorText(error)
      updateFollowUp(key, { busy: '', error: message, success: '' })
      actions.showToast('启用自动化失败', message, 'error')
      await refreshDetection()
    }
  }

  const testSshHost = async (result: OrcaImportResultItem) => {
    const hostId = result.sshHostId
    if (!hostId) return
    const key = `ssh:${hostId}`
    if (followUp[key]?.busy) return
    updateFollowUp(key, { busy: 'test', error: '', success: '' })
    try {
      const listed = await sshApi.listSshHosts()
      const host = (listed.items ?? []).find(
        (item) => item.id === hostId || item.hostId === hostId,
      )
      if (!host) throw new Error('未找到已导入的 SSH 主机，可能已被删除。')
      const tested = await sshApi.testSshHost(host.hostId ?? host.id, host.version)
      await refreshDetection()
      if (tested.state === 'ok') {
        const fingerprint = tested.fingerprint
          ? `，指纹 ${tested.fingerprint.slice(0, 24)}${tested.fingerprint.length > 24 ? '…' : ''}`
          : ''
        const latency =
          typeof tested.latencyMs === 'number' ? `，耗时 ${tested.latencyMs} ms` : ''
        updateFollowUp(key, {
          busy: '',
          error: '',
          success: `连接测试通过${fingerprint}${latency}。`,
        })
        actions.showToast('SSH 主机连接测试通过', result.name, 'ok')
      } else {
        const message = tested.reason ?? `连接测试未通过（${tested.state}）。`
        updateFollowUp(key, { busy: '', error: message, success: '' })
        actions.showToast('SSH 主机连接测试未通过', message, 'warn')
      }
    } catch (error) {
      const message = errorText(error)
      updateFollowUp(key, { busy: '', error: message, success: '' })
      actions.showToast('SSH 主机连接测试失败', message, 'error')
      await refreshDetection()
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
  const hasImportedResults = results.some((item) => item.status === 'imported')
  const importedMcpResults = results.filter(
    (item) => item.status === 'imported' && item.kind === 'mcp_server' && Boolean(item.mcpServerId),
  )
  const importedSshResults = results.filter(
    (item) => item.status === 'imported' && item.kind === 'ssh_host' && Boolean(item.sshHostId),
  )
  const importedBotResults = results.filter(
    (item) => item.status === 'imported' && item.kind === 'bot' && Boolean(item.botId),
  )
  const importedAutomationResults = results.filter(
    (item) =>
      item.status === 'imported' && item.kind === 'automation' && Boolean(item.automationId),
  )
  const followUpItemCount =
    importedMcpResults.length +
    importedSshResults.length +
    importedBotResults.length +
    importedAutomationResults.length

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
                              onChange={(event) => {
                                setSelectionDirty(true)
                                setProjectCodes((previous) => ({
                                  ...previous,
                                  [project.id]: event.target.value.toUpperCase(),
                                }))
                              }}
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

            {hasImportedResults ? (
              <div
                className="studio-orca-import__section"
                role="region"
                aria-label="导入后操作"
                data-orca-followup-panel="true"
              >
                <div className="between">
                  <h4>导入后操作</h4>
                  <button
                    type="button"
                    className="btn"
                    onClick={() => void rescanFollowUp()}
                    disabled={rescanBusy}
                    data-orca-followup-action="rescan"
                  >
                    {rescanBusy ? (
                      <Loader2 size={13} className="page-spin" aria-hidden="true" />
                    ) : (
                      <RefreshCw size={13} aria-hidden="true" />
                    )}
                    {rescanBusy ? '正在重新扫描…' : '重新扫描'}
                  </button>
                </div>
                <small className="studio-orca-import__hint">
                  导入的 MCP 服务、Bot、自动化与 SSH
                  主机需要逐项核对后手动启用或测试；每项操作完成会自动重新扫描并刷新候选状态。
                </small>
                {rescanMessage ? (
                  <p
                    className={`page-notice ${rescanMessage.tone === 'error' ? 'page-notice--error' : 'page-notice--ok'}`}
                    role={rescanMessage.tone === 'error' ? 'alert' : 'status'}
                  >
                    {rescanMessage.text}
                  </p>
                ) : null}
                {followUpItemCount === 0 ? (
                  <small>
                    本次导入没有需要后续启用的 MCP 服务、Bot、自动化或需要测试的 SSH
                    主机；可重新扫描确认最新状态。
                  </small>
                ) : (
                  <div className="studio-orca-import__list">
                    {importedMcpResults.map((result) => {
                      const serverId = result.mcpServerId!
                      const key = `mcp:${serverId}`
                      const state = followUp[key] ?? {}
                      const enabled = Boolean(mcpEnabled[serverId])
                      const rowState = state.busy
                        ? 'busy'
                        : state.error
                          ? 'error'
                          : state.success
                            ? 'ok'
                            : 'idle'
                      return (
                        <div
                          key={key}
                          className="studio-orca-import__item"
                          data-orca-followup={key}
                          data-orca-followup-kind="mcp"
                          data-followup-state={rowState}
                        >
                          <Server
                            size={15}
                            aria-hidden="true"
                            className="studio-orca-import__icon"
                          />
                          <div className="stack flex">
                            <b>
                              MCP 服务 · {result.name}
                              <Pill tone={enabled ? 'ok' : 'muted'}>
                                {enabled ? '已启用' : '待启用'}
                              </Pill>
                            </b>
                            <small>
                              启用后可探测或同步工具；探测与同步会连接真实 MCP
                              服务并刷新工具列表，不会自动授权工具。
                            </small>
                            <div className="row" style={{ flexWrap: 'wrap' }}>
                              <button
                                type="button"
                                className="btn"
                                onClick={() => void enableMcpServer(result)}
                                disabled={Boolean(state.busy) || enabled}
                                data-orca-followup-action="enable-mcp"
                              >
                                {state.busy === 'enable' ? (
                                  <Loader2
                                    size={13}
                                    className="page-spin"
                                    aria-hidden="true"
                                  />
                                ) : (
                                  <Check size={13} aria-hidden="true" />
                                )}
                                {state.busy === 'enable'
                                  ? '启用中…'
                                  : enabled
                                    ? '已启用 MCP 服务'
                                    : '启用 MCP 服务'}
                              </button>
                              <button
                                type="button"
                                className="btn"
                                onClick={() => void refreshMcpTools(result, 'probe')}
                                disabled={Boolean(state.busy) || !enabled}
                                data-orca-followup-action="probe-mcp"
                              >
                                {state.busy === 'probe' ? (
                                  <Loader2
                                    size={13}
                                    className="page-spin"
                                    aria-hidden="true"
                                  />
                                ) : null}
                                {state.busy === 'probe' ? '探测中…' : '探测工具'}
                              </button>
                              <button
                                type="button"
                                className="btn"
                                onClick={() => void refreshMcpTools(result, 'sync')}
                                disabled={Boolean(state.busy) || !enabled}
                                data-orca-followup-action="sync-mcp"
                              >
                                {state.busy === 'sync' ? (
                                  <Loader2
                                    size={13}
                                    className="page-spin"
                                    aria-hidden="true"
                                  />
                                ) : null}
                                {state.busy === 'sync' ? '同步中…' : '同步工具'}
                              </button>
                            </div>
                            {!enabled && !state.busy ? (
                              <small>请先启用 MCP 服务，再探测或同步工具。</small>
                            ) : null}
                            {state.error ? (
                              <small className="warn" role="alert">
                                {state.error}
                              </small>
                            ) : null}
                            {state.success ? <small role="status">{state.success}</small> : null}
                          </div>
                        </div>
                      )
                    })}

                    {importedBotResults.map((result) => {
                      const botId = result.botId!
                      const key = `bot:${botId}`
                      const state = followUp[key] ?? {}
                      const enabled = Boolean(botEnabled[botId])
                      const pendingAutomations = pendingAutomationsForBot(detection, result.name)
                      const rowState = state.busy
                        ? 'busy'
                        : state.error
                          ? 'error'
                          : state.success
                            ? 'ok'
                            : 'idle'
                      return (
                        <div
                          key={key}
                          className="studio-orca-import__item"
                          data-orca-followup={key}
                          data-orca-followup-kind="bot"
                          data-followup-state={rowState}
                        >
                          <Bot
                            size={15}
                            aria-hidden="true"
                            className="studio-orca-import__icon"
                          />
                          <div className="stack flex">
                            <b>
                              Bot · {result.name}
                              <Pill tone={enabled ? 'ok' : 'muted'}>
                                {enabled ? '已启用' : '待启用'}
                              </Pill>
                            </b>
                            <small>
                              默认停用；请核对模型、工具与项目范围后手动启用。启用后会自动重新扫描，关联自动化会变为可导入候选。
                            </small>
                            {pendingAutomations.length > 0 && !enabled ? (
                              <small className="warn">
                                有 {pendingAutomations.length} 个自动化等待此 Bot
                                启用：{pendingAutomations.map((item) => item.name).join('、')}
                                ；启用后会自动重新扫描并勾选可导入项。
                              </small>
                            ) : null}
                            <div className="row" style={{ flexWrap: 'wrap' }}>
                              <button
                                type="button"
                                className="btn"
                                onClick={() => void enableBot(result)}
                                disabled={Boolean(state.busy) || enabled}
                                data-orca-followup-action="enable-bot"
                              >
                                {state.busy === 'enable' ? (
                                  <Loader2
                                    size={13}
                                    className="page-spin"
                                    aria-hidden="true"
                                  />
                                ) : (
                                  <Check size={13} aria-hidden="true" />
                                )}
                                {state.busy === 'enable'
                                  ? '启用中…'
                                  : enabled
                                    ? '已启用 Bot'
                                    : '启用 Bot'}
                              </button>
                            </div>
                            {state.error ? (
                              <small className="warn" role="alert">
                                {state.error}
                              </small>
                            ) : null}
                            {state.success ? <small role="status">{state.success}</small> : null}
                          </div>
                        </div>
                      )
                    })}

                    {importedAutomationResults.map((result) => {
                      const automationId = result.automationId!
                      const key = `automation:${automationId}`
                      const state = followUp[key] ?? {}
                      const enabled = Boolean(automationEnabled[automationId])
                      const rowState = state.busy
                        ? 'busy'
                        : state.error
                          ? 'error'
                          : state.success
                            ? 'ok'
                            : 'idle'
                      return (
                        <div
                          key={key}
                          className="studio-orca-import__item"
                          data-orca-followup={key}
                          data-orca-followup-kind="automation"
                          data-followup-state={rowState}
                        >
                          <CalendarClock
                            size={15}
                            aria-hidden="true"
                            className="studio-orca-import__icon"
                          />
                          <div className="stack flex">
                            <b>
                              自动化 · {result.name}
                              <Pill tone={enabled ? 'ok' : 'muted'}>
                                {enabled ? '已启用' : '待启用'}
                              </Pill>
                            </b>
                            <small>
                              默认停用；请核对关联 Bot、项目与触发时间后手动启用。启用后调度才会生效。
                            </small>
                            <div className="row" style={{ flexWrap: 'wrap' }}>
                              <button
                                type="button"
                                className="btn"
                                onClick={() => void enableAutomation(result)}
                                disabled={Boolean(state.busy) || enabled}
                                data-orca-followup-action="enable-automation"
                              >
                                {state.busy === 'enable' ? (
                                  <Loader2
                                    size={13}
                                    className="page-spin"
                                    aria-hidden="true"
                                  />
                                ) : (
                                  <Check size={13} aria-hidden="true" />
                                )}
                                {state.busy === 'enable'
                                  ? '启用中…'
                                  : enabled
                                    ? '已启用自动化'
                                    : '启用自动化'}
                              </button>
                            </div>
                            {state.error ? (
                              <small className="warn" role="alert">
                                {state.error}
                              </small>
                            ) : null}
                            {state.success ? <small role="status">{state.success}</small> : null}
                          </div>
                        </div>
                      )
                    })}

                    {importedSshResults.map((result) => {
                      const sshHostId = result.sshHostId!
                      const key = `ssh:${sshHostId}`
                      const state = followUp[key] ?? {}
                      const tested = Boolean(state.success)
                      const rowState = state.busy
                        ? 'busy'
                        : state.error
                          ? 'error'
                          : state.success
                            ? 'ok'
                            : 'idle'
                      return (
                        <div
                          key={key}
                          className="studio-orca-import__item"
                          data-orca-followup={key}
                          data-orca-followup-kind="ssh"
                          data-followup-state={rowState}
                        >
                          <Terminal
                            size={15}
                            aria-hidden="true"
                            className="studio-orca-import__icon"
                          />
                          <div className="stack flex">
                            <b>
                              SSH 主机 · {result.name}
                              <Pill tone={tested ? 'ok' : 'muted'}>
                                {tested ? '连接测试通过' : '待测试'}
                              </Pill>
                            </b>
                            <small>请手动测试 SSH 连接并核对主机指纹；测试会真实连接远端主机。</small>
                            <div className="row" style={{ flexWrap: 'wrap' }}>
                              <button
                                type="button"
                                className="btn"
                                onClick={() => void testSshHost(result)}
                                disabled={Boolean(state.busy)}
                                data-orca-followup-action="test-ssh"
                              >
                                {state.busy === 'test' ? (
                                  <Loader2
                                    size={13}
                                    className="page-spin"
                                    aria-hidden="true"
                                  />
                                ) : (
                                  <Terminal size={13} aria-hidden="true" />
                                )}
                                {state.busy === 'test' ? '测试中…' : '测试 SSH 连接'}
                              </button>
                            </div>
                            {state.error ? (
                              <small className="warn" role="alert">
                                {state.error}
                              </small>
                            ) : null}
                            {state.success ? <small role="status">{state.success}</small> : null}
                          </div>
                        </div>
                      )
                    })}
                  </div>
                )}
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
