import { useCallback, useEffect, useId, useRef, useState } from 'react'
import {
  BookOpen,
  Bot,
  CalendarClock,
  Check,
  ChevronDown,
  CircleAlert,
  Copy,
  Download,
  Folder,
  Globe,
  Loader2,
  Package,
  History,
  RefreshCw,
  Search,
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
  type StudioProfileItem,
} from '../../../api'
import { listStudioAutomations, type P1AutomationItem } from '../../../features/studio/p1/p1Api'
import { p2Api } from '../../../features/studio/p2/p2Api'
import { providerProtocolLabel } from '../../providerProtocol'
import { useModelCatalog, useStudio, useStudioActions } from '../../store'
import { sshApi } from '../../tools/sshApi'
import { errorText } from '../../types'
import { ErrorLine, LoadingLine, Pill, PrefSection, formatDateTime, pageWrite, type PillTone } from '../ui'
import { useSettingsDirtySource } from './settingsGuard'

interface FollowUpActionState {
  busy?: '' | 'enable' | 'probe' | 'sync' | 'test'
  error?: string
  success?: string
}

const BOT_TOOL_LABELS: Record<string, string> = {
  files: '文件',
  images: '图片',
  checks: '检查',
  preview: '预览',
  write: '写入',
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
  if (kind === 'plugin') return '插件'
  if (kind === 'session') return '历史会话'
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

function selectedIdsFor<T extends { id: string; eligible: boolean }>(
  items: T[],
  previous: Set<string>,
  preserve: boolean,
): Set<string> {
  return new Set(
    items
      .filter((item) => item.eligible && (!preserve || previous.has(item.id)))
      .map((item) => item.id),
  )
}

function eligibleCandidateCount(detection: OrcaImportDetection): number {
  return (
    detection.projects.filter((item) => item.eligible).length +
    detection.providers.filter((item) => item.eligible).length +
    (detection.mcpServers ?? []).filter((item) => item.eligible).length +
    (detection.sshHosts ?? []).filter((item) => item.eligible).length +
    (detection.skills ?? []).filter((item) => item.eligible).length +
    (detection.bots ?? []).filter((item) => item.eligible).length +
    (detection.automations ?? []).filter((item) => item.eligible).length +
    (detection.plugins ?? []).filter((item) => item.eligible).length +
    (detection.sessions ?? []).filter((item) => item.eligible).length
  )
}

function selectionMeta(selected: number, eligible: number, total: number): string {
  return eligible > 0
    ? `已选 ${selected} / 可导入 ${eligible} · 共 ${total} 个`
    : `共 ${total} 个 · 暂无可导入`
}

export function OrcaImportSettings() {
  const actions = useStudioActions()
  const projects = useStudio((state) => state.projects)
  const targets = useStudio((state) => state.targets)
  const modelCatalog = useModelCatalog()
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
  const [selectedPlugins, setSelectedPlugins] = useState<Set<string>>(new Set())
  const [selectedSessions, setSelectedSessions] = useState<Set<string>>(new Set())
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
  const [botProfiles, setBotProfiles] = useState<Record<string, StudioProfileItem>>({})
  const [automationItems, setAutomationItems] = useState<Record<string, P1AutomationItem>>({})
  const [rescanBusy, setRescanBusy] = useState(false)
  const [rescanMessage, setRescanMessage] = useState<{
    tone: 'ok' | 'error'
    text: string
    origin: 'summary' | 'followup'
  } | null>(null)
  const [rescanDetailOpen, setRescanDetailOpen] = useState(false)
  const [expandedCodeId, setExpandedCodeId] = useState<string | null>(null)
  const [copiedCodeId, setCopiedCodeId] = useState<string | null>(null)
  const [resultSeq, setResultSeq] = useState(0)
  const sourcesDetailsRef = useRef<HTMLDetailsElement>(null)
  const codeIdPrefix = useId()

  const applyDetection = useCallback(
    (next: OrcaImportDetection, preserveSelection = false) => {
      setDetection(next)
      setSelectedProjects((previous) =>
        selectedIdsFor(next.projects, previous, preserveSelection),
      )
      setSelectedProviders((previous) =>
        selectedIdsFor(next.providers, previous, preserveSelection),
      )
      setSelectedMcpServers((previous) =>
        selectedIdsFor(next.mcpServers ?? [], previous, preserveSelection),
      )
      setSelectedSshHosts((previous) =>
        selectedIdsFor(next.sshHosts ?? [], previous, preserveSelection),
      )
      setSelectedSkills((previous) =>
        selectedIdsFor(next.skills ?? [], previous, preserveSelection),
      )
      setSelectedBots((previous) =>
        selectedIdsFor(next.bots ?? [], previous, preserveSelection),
      )
      setSelectedAutomations((previous) =>
        selectedIdsFor(next.automations ?? [], previous, preserveSelection),
      )
      setSelectedPlugins((previous) =>
        selectedIdsFor(next.plugins ?? [], previous, preserveSelection),
      )
      setSelectedSessions((previous) =>
        selectedIdsFor(next.sessions ?? [], previous, preserveSelection),
      )
      setProjectCodes((previous) => {
        const nextCodes: Record<string, string> = {}
        for (const item of next.projects) {
          nextCodes[item.id] =
            preserveSelection && previous[item.id] !== undefined
              ? previous[item.id]
              : item.suggestedCode
        }
        return nextCodes
      })
      if (!preserveSelection) setSelectionDirty(false)
    },
    [],
  )

  const load = useCallback(
    async (preserveResults = false, preserveSelection = false) => {
      if (!preserveResults) {
        setLoading(true)
        setLoadError('')
      }
      try {
        const next = await detectOrcaImport()
        applyDetection(next, preserveSelection)
        if (!preserveResults) setResults([])
        setLoadError('')
      } catch (error) {
        const message = errorText(error)
        if (preserveResults) {
          actions.showToast('刷新 Orca 配置失败', message, 'error')
        } else {
          setLoadError(message)
        }
      } finally {
        if (!preserveResults) setLoading(false)
      }
    },
    [actions, applyDetection],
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

  const togglePlugin = (id: string) => {
    setSelectionDirty(true)
    setSelectedPlugins((previous) => toggleInSet(previous, id))
  }

  const toggleSession = (id: string) => {
    setSelectionDirty(true)
    setSelectedSessions((previous) => toggleInSet(previous, id))
  }

  const loadImportedDetails = useCallback(async (items: OrcaImportResultItem[]) => {
    const botIds = new Set(
      items
        .filter((item) => item.kind === 'bot' && item.status === 'imported' && item.botId)
        .map((item) => item.botId!),
    )
    const automationIds = new Set(
      items
        .filter(
          (item) => item.kind === 'automation' && item.status === 'imported' && item.automationId,
        )
        .map((item) => item.automationId!),
    )
    if (botIds.size === 0 && automationIds.size === 0) return
    const [profileResult, automationResult] = await Promise.allSettled([
      botIds.size > 0 ? listStudioProfiles({ kind: 'bot' }) : Promise.resolve({ items: [] }),
      automationIds.size > 0 ? listStudioAutomations() : Promise.resolve({ items: [] }),
    ])
    if (profileResult.status === 'fulfilled') {
      const next: Record<string, StudioProfileItem> = {}
      for (const item of profileResult.value.items ?? []) {
        if (botIds.has(item.id)) next[item.id] = item
      }
      setBotProfiles((current) => ({ ...current, ...next }))
    }
    if (automationResult.status === 'fulfilled') {
      const next: Record<string, P1AutomationItem> = {}
      for (const item of automationResult.value.items ?? []) {
        if (automationIds.has(item.id)) next[item.id] = item
      }
      setAutomationItems((current) => ({ ...current, ...next }))
    }
  }, [])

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
    const plugins = (detection.plugins ?? [])
      .filter((item) => selectedPlugins.has(item.id) && item.eligible)
      .map((item) => ({ id: item.id }))
    const sessions = (detection.sessions ?? [])
      .filter((item) => selectedSessions.has(item.id) && item.eligible)
      .map((item) => ({ id: item.id }))
    if (
      projects.length === 0 &&
      providers.length === 0 &&
      mcpServers.length === 0 &&
      sshHosts.length === 0 &&
      skills.length === 0 &&
      bots.length === 0 &&
      automations.length === 0 &&
      plugins.length === 0 &&
      sessions.length === 0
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
    setBotProfiles({})
    setAutomationItems({})
    setRescanMessage(null)
    try {
      const response = await importFromOrca(
        { projects, providers, mcpServers, sshHosts, skills, bots, automations, plugins, sessions },
        newClientKey('studio-orca-import'),
      )
      const nextResults = Array.isArray(response.results) ? response.results : []
      setResults(nextResults)
      setResultSeq((sequence) => sequence + 1)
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
      await loadImportedDetails(nextResults)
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

  const rescanCandidates = async (origin: 'summary' | 'followup') => {
    if (rescanBusy) return
    setRescanBusy(true)
    setRescanMessage(null)
    setRescanDetailOpen(false)
    try {
      const next = await detectOrcaImport()
      applyDetection(next, true)
      setLoadError('')
      const eligibleCount = eligibleCandidateCount(next)
      setRescanMessage({
        tone: 'ok',
        origin,
        text: `当前有 ${eligibleCount} 项可导入候选；已保留此前勾选与项目代号。`,
      })
      actions.showToast('Orca 配置已重新扫描', `当前有 ${eligibleCount} 项可导入候选。`, 'ok')
    } catch (error) {
      const message = errorText(error)
      setRescanMessage({
        tone: 'error',
        origin,
        text: `重新扫描失败：${message}`,
      })
      actions.showToast('重新扫描 Orca 配置失败', message, 'error')
    } finally {
      setRescanBusy(false)
    }
  }

  const revealSources = () => {
    const details = sourcesDetailsRef.current
    if (!details) return
    details.open = true
    window.requestAnimationFrame(() => {
      details.scrollIntoView({ block: 'nearest' })
      details.querySelector<HTMLElement>('summary')?.focus({ preventScroll: true })
    })
  }

  const copyProjectCode = async (projectId: string, value: string) => {
    const code = value.trim()
    if (!code) return
    try {
      if (!navigator.clipboard?.writeText) throw new Error('当前环境不支持剪贴板')
      await navigator.clipboard.writeText(code)
      setCopiedCodeId(projectId)
      actions.showToast('已复制项目代号', code, 'ok')
      window.setTimeout(() => {
        setCopiedCodeId((current) => (current === projectId ? null : current))
      }, 1600)
    } catch (error) {
      actions.showToast('复制项目代号失败', errorText(error), 'error')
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
      let successMessage = '已自动重新扫描 Orca 配置。'
      if (next) {
        const eligibleAutomationsForBot = (next.automations ?? []).filter(
          (item) =>
            item.eligible &&
            (item.ownerId === botId || item.ownerName === result.name),
        )
        if (eligibleAutomationsForBot.length > 0) {
          successMessage = `已自动重新扫描；${eligibleAutomationsForBot.length} 个关联自动化现可导入并已勾选，请点击底部“导入”按钮确认。`
        }
      }
      setBotEnabled((previous) => ({ ...previous, [botId]: true }))
      setBotProfiles((previous) => ({ ...previous, [botId]: updated }))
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
      setAutomationItems((previous) => ({ ...previous, [automationId]: updated }))
      updateFollowUp(key, {
        busy: '',
        error: '',
        success: '当前卡片已显示执行 Bot、项目、时区与下次执行；自动触发取决于全局定时调度。',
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
          success: `连接检查通过${fingerprint}${latency}。`,
        })
        actions.showToast('SSH 主机连接检查通过', result.name, 'ok')
      } else {
        const message = tested.reason ?? `连接检查未通过（${tested.state}）。`
        updateFollowUp(key, { busy: '', error: message, success: '' })
        actions.showToast('SSH 主机连接检查未通过', message, 'warn')
      }
    } catch (error) {
      const message = errorText(error)
      updateFollowUp(key, { busy: '', error: message, success: '' })
      actions.showToast('SSH 主机连接检查失败', message, 'error')
      await refreshDetection()
    }
  }

  const projectCandidates = detection?.projects ?? []
  const providerCandidates = detection?.providers ?? []
  const mcpCandidates = detection?.mcpServers ?? []
  const sshCandidates = detection?.sshHosts ?? []
  const skillCandidates = detection?.skills ?? []
  const botCandidates = detection?.bots ?? []
  const automationCandidates = detection?.automations ?? []
  const pluginCandidates = detection?.plugins ?? []
  const sessionCandidates = detection?.sessions ?? []
  const eligibleProjects = projectCandidates.filter((item) => item.eligible).length
  const eligibleProviders = providerCandidates.filter((item) => item.eligible).length
  const eligibleMcp = mcpCandidates.filter((item) => item.eligible).length
  const eligibleSsh = sshCandidates.filter((item) => item.eligible).length
  const eligibleSkills = skillCandidates.filter((item) => item.eligible).length
  const eligibleBots = botCandidates.filter((item) => item.eligible).length
  const eligibleAutomations = automationCandidates.filter((item) => item.eligible).length
  const eligiblePlugins = pluginCandidates.filter((item) => item.eligible).length
  const eligibleSessions = sessionCandidates.filter((item) => item.eligible).length
  const selectedProjectsCount = projectCandidates.filter(
    (item) => item.eligible && selectedProjects.has(item.id),
  ).length
  const selectedProvidersCount = providerCandidates.filter(
    (item) => item.eligible && selectedProviders.has(item.id),
  ).length
  const selectedMcpCount = mcpCandidates.filter(
    (item) => item.eligible && selectedMcpServers.has(item.id),
  ).length
  const selectedSshCount = sshCandidates.filter(
    (item) => item.eligible && selectedSshHosts.has(item.id),
  ).length
  const selectedSkillsCount = skillCandidates.filter(
    (item) => item.eligible && selectedSkills.has(item.id),
  ).length
  const selectedBotsCount = botCandidates.filter(
    (item) => item.eligible && selectedBots.has(item.id),
  ).length
  const selectedAutomationsCount = automationCandidates.filter(
    (item) => item.eligible && selectedAutomations.has(item.id),
  ).length
  const selectedPluginsCount = pluginCandidates.filter(
    (item) => item.eligible && selectedPlugins.has(item.id),
  ).length
  const selectedSessionsCount = sessionCandidates.filter(
    (item) => item.eligible && selectedSessions.has(item.id),
  ).length
  const eligibleTotal =
    eligibleProjects +
    eligibleProviders +
    eligibleMcp +
    eligibleSsh +
    eligibleSkills +
    eligibleBots +
    eligibleAutomations +
    eligiblePlugins +
    eligibleSessions
  const selectedCount =
    selectedProjectsCount +
    selectedProvidersCount +
    selectedMcpCount +
    selectedSshCount +
    selectedSkillsCount +
    selectedBotsCount +
    selectedAutomationsCount +
    selectedPluginsCount +
    selectedSessionsCount
  const profileSources = detection?.sources.orcaProfiles ?? []
  const configSources = detection?.sources.opencodeConfigs ?? []
  const skillSources = detection?.skillSources ?? []
  const sourceCount = profileSources.length + configSources.length + skillSources.length
  const hasImportedResults = results.some((item) => item.status === 'imported')
  const importedResults = results.filter((item) => item.status === 'imported')
  const attentionResults = results.filter(
    (item) => item.status !== 'imported' || item.credentialState === 'missing',
  )
  const successfulResults = results.filter(
    (item) => item.status === 'imported' && item.credentialState !== 'missing',
  )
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

  const renderRescanStatusButton = (origin: 'summary' | 'followup') => {
    if (!rescanMessage || rescanMessage.origin !== origin) return null
    const isError = rescanMessage.tone === 'error'
    return (
      <button
        type="button"
        className={`studio-orca-import__rescan-status${isError ? ' is-error' : ' is-ok'}`}
        aria-expanded={rescanDetailOpen}
        aria-controls={`orca-rescan-detail-${origin}`}
        title="查看重新扫描详情"
        onClick={() => setRescanDetailOpen((open) => !open)}
      >
        {isError ? (
          <CircleAlert size={13} aria-hidden="true" />
        ) : (
          <Check size={13} aria-hidden="true" />
        )}
        <span aria-live={isError ? 'assertive' : 'polite'}>
          {isError ? '扫描失败，重试' : '已更新'}
        </span>
        <ChevronDown
          size={12}
          className={rescanDetailOpen ? 'is-open' : undefined}
          aria-hidden="true"
        />
      </button>
    )
  }

  const renderRescanStatusDetail = (origin: 'summary' | 'followup') => {
    if (!rescanMessage || rescanMessage.origin !== origin || !rescanDetailOpen) return null
    return (
      <p
        id={`orca-rescan-detail-${origin}`}
        className={`studio-orca-import__rescan-detail is-${rescanMessage.tone}`}
        role={rescanMessage.tone === 'error' ? 'alert' : 'status'}
      >
        {rescanMessage.text}
      </p>
    )
  }

  const renderResultRow = (result: OrcaImportResultItem) => (
    <div
      key={`${result.kind}:${result.id}`}
      className="studio-orca-import__result-row"
      data-import-status={result.status}
      data-import-credential={result.credentialState ?? undefined}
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
  )

  return (
    <PrefSection title="从 Orca 导入">
      <div className="studio-orca-import">
        <p className="studio-orca-import__hint">
          只读扫描本机配置，不会修改 Orca 原配置。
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
            {detection.detected ? (
              <div className="studio-orca-import__summary">
                <div className="stack flex">
                  <b>
                    {eligibleTotal > 0
                      ? `发现 ${eligibleTotal} 项可导入候选`
                      : '已找到配置，但没有新的可导入项'}
                  </b>
                  <small>
                    {eligibleTotal > 0
                      ? `已读取 ${sourceCount} 个来源 · 不复制明文密钥、请求头或环境变量 · MCP、Bot 与自动化默认停用。`
                      : '已存在或暂不支持的候选不会重复导入；可展开查找位置核对来源。'}
                  </small>
                </div>
                <div className="studio-orca-import__summary-actions">
                  {renderRescanStatusButton('summary')}
                  <button
                    type="button"
                    className="btn"
                    onClick={() => void rescanCandidates('summary')}
                    disabled={busy || rescanBusy}
                    aria-label="重新扫描 Orca 配置"
                  >
                    <RefreshCw
                      size={13}
                      className={rescanBusy ? 'page-spin' : undefined}
                      aria-hidden="true"
                    />
                    {rescanBusy ? '正在重新扫描…' : '重新扫描'}
                  </button>
                </div>
              </div>
            ) : (
              <div className="studio-orca-import__empty" role="status">
                <Search size={18} aria-hidden="true" />
                <div className="stack flex">
                  <b>未找到可读取的 Orca 配置</b>
                  <small>
                    已查找 Orca 的 profile-state.db、技能目录与 OpenCode 的
                    opencode.json/opencode.jsonc。启动 Orca 或补充配置后重新扫描即可。
                  </small>
                  <div className="studio-orca-import__empty-actions">
                    {renderRescanStatusButton('summary')}
                    <button type="button" className="btn" onClick={revealSources}>
                      查看查找位置
                    </button>
                    <button
                      type="button"
                      className="btn"
                      onClick={() => void rescanCandidates('summary')}
                      disabled={busy || rescanBusy}
                    >
                      <RefreshCw
                        size={13}
                        className={rescanBusy ? 'page-spin' : undefined}
                        aria-hidden="true"
                      />
                      {rescanBusy ? '正在重新扫描…' : '重新扫描'}
                    </button>
                  </div>
                </div>
              </div>
            )}
            {renderRescanStatusDetail('summary')}

            {detection.warnings.length > 0 ? (
              <div className="cat-notice warn" role="status">
                {detection.warnings.map((warning) => (
                  <div key={warning}>{warning}</div>
                ))}
              </div>
            ) : null}

            <details className="studio-orca-import__sources" ref={sourcesDetailsRef}>
              <summary>{sourceCount > 0 ? '查看扫描来源' : '查看查找位置'}</summary>
              <ul>
                {sourceCount === 0 ? (
                  <>
                    <li>
                      Orca profile 数据库：Orca 应用数据目录中的{' '}
                      <code>profile-state.db</code>
                    </li>
                    <li>
                      Orca 技能目录：Orca 应用数据目录下的 <code>skills/</code>
                    </li>
                    <li>
                      OpenCode 配置：配置目录中的 <code>opencode.json</code> 或{' '}
                      <code>opencode.jsonc</code>
                    </li>
                  </>
                ) : (
                  <>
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
                  </>
                )}
              </ul>
            </details>

            {importError ? (
              <p className="page-notice page-notice--error" role="alert">
                <CircleAlert size={14} aria-hidden="true" />
                <span>{importError}</span>
              </p>
            ) : null}

            {results.length > 0 ? (
              <div className="studio-orca-import__results" role="status">
                <div className="studio-orca-import__results-head">
                  <h4>最近一次导入结果</h4>
                  <small>
                    {[
                      importedResults.length > 0
                        ? `已导入 ${importedResults.length} 项`
                        : '',
                      attentionResults.length > 0
                        ? `需处理 ${attentionResults.length} 项`
                        : '',
                    ]
                      .filter(Boolean)
                      .join(' · ')}
                  </small>
                </div>
                {attentionResults.length > 0 ? (
                  <div className="studio-orca-import__result-group">
                    <b className="studio-orca-import__result-group-title">
                      需要处理 · {attentionResults.length}
                    </b>
                    <div className="studio-orca-import__list">
                      {attentionResults.map(renderResultRow)}
                    </div>
                  </div>
                ) : null}
                {successfulResults.length > 0 ? (
                  <details
                    className="studio-orca-import__successes"
                    key={`successes-${resultSeq}`}
                  >
                    <summary>
                      <Check size={14} aria-hidden="true" />
                      <span>其余已导入 · {successfulResults.length} 项</span>
                      <small>查看明细</small>
                      <ChevronDown
                        size={13}
                        className="studio-orca-import__success-chevron"
                        aria-hidden="true"
                      />
                    </summary>
                    <div className="studio-orca-import__list">
                      {successfulResults.map(renderResultRow)}
                    </div>
                  </details>
                ) : null}
              </div>
            ) : null}

            {detection.projects.length > 0 ? (
              <div className="studio-orca-import__section">
                <div className="between">
                  <h4>项目</h4>
                  <small>
                    {selectionMeta(
                      selectedProjectsCount,
                      eligibleProjects,
                      detection.projects.length,
                    )}
                  </small>
                </div>
                <div className="studio-orca-import__list" aria-label="Orca 项目候选">
                  {detection.projects.map((project) => {
                    const selected = selectedProjects.has(project.id)
                    const codeValue = projectCodes[project.id] ?? project.suggestedCode
                    const codeExpanded = expandedCodeId === project.id
                    const codeInputId = `${codeIdPrefix}-${project.id.replace(/[^a-zA-Z0-9_-]/g, '_')}`
                    return (
                      <div
                        key={project.id}
                        className={`studio-orca-import__item${project.eligible ? '' : ' is-disabled'}${codeExpanded ? ' is-code-expanded' : ''}`}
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
                          <div
                            className={`studio-orca-import__code${codeExpanded ? ' is-expanded' : ''}`}
                          >
                            <label htmlFor={codeInputId}>项目代号</label>
                            <div className="studio-orca-import__code-controls">
                              <input
                                id={codeInputId}
                                aria-label={`项目代号 ${project.name}`}
                                value={codeValue}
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
                              {codeExpanded ? (
                                <>
                                  <button
                                    type="button"
                                    className="studio-orca-import__code-action"
                                    onClick={() => void copyProjectCode(project.id, codeValue)}
                                    title="复制完整项目代号"
                                  >
                                    <Copy size={12} aria-hidden="true" />
                                    {copiedCodeId === project.id ? '已复制' : '复制'}
                                  </button>
                                  <button
                                    type="button"
                                    className="studio-orca-import__code-action"
                                    aria-expanded="true"
                                    onClick={() => setExpandedCodeId(null)}
                                    title="收起完整项目代号"
                                  >
                                    收起
                                  </button>
                                </>
                              ) : codeValue.length > 12 ? (
                                <button
                                  type="button"
                                  className="studio-orca-import__code-action studio-orca-import__code-action--expand"
                                  aria-expanded="false"
                                  onClick={() => setExpandedCodeId(project.id)}
                                  title="查看完整项目代号"
                                >
                                  查看完整
                                </button>
                              ) : null}
                            </div>
                            {codeExpanded ? (
                              <code className="studio-orca-import__code-full">
                                {codeValue || '未填写'}
                              </code>
                            ) : null}
                          </div>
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
                    {selectionMeta(
                      selectedProvidersCount,
                      eligibleProviders,
                      detection.providers.length,
                    )}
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
                    {selectionMeta(selectedMcpCount, eligibleMcp, mcpCandidates.length)}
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
                    {selectionMeta(selectedSshCount, eligibleSsh, sshCandidates.length)}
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
                    {selectionMeta(
                      selectedSkillsCount,
                      eligibleSkills,
                      skillCandidates.length,
                    )}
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
                    {selectionMeta(selectedBotsCount, eligibleBots, botCandidates.length)}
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
                    {selectionMeta(
                      selectedAutomationsCount,
                      eligibleAutomations,
                      automationCandidates.length,
                    )}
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

            {pluginCandidates.length > 0 ? (
              <div className="studio-orca-import__section">
                <div className="between">
                  <h4>Orca 插件</h4>
                  <small>
                    {selectionMeta(selectedPluginsCount, eligiblePlugins, pluginCandidates.length)}
                  </small>
                </div>
                <div className="studio-orca-import__list" aria-label="Orca 插件候选">
                  {pluginCandidates.map((plugin) => {
                    const selected = selectedPlugins.has(plugin.id)
                    return (
                      <div
                        key={plugin.id}
                        className={`studio-orca-import__item${plugin.eligible ? '' : ' is-disabled'}`}
                        data-orca-plugin={plugin.id}
                        data-orca-id={plugin.id}
                      >
                        <input
                          type="checkbox"
                          aria-label={`导入插件 ${plugin.name}`}
                          checked={selected}
                          disabled={!plugin.eligible || busy}
                          onChange={() => togglePlugin(plugin.id)}
                        />
                        <Package size={15} aria-hidden="true" className="studio-orca-import__icon" />
                        <div className="stack flex">
                          <b>
                            {plugin.name}
                            {plugin.version ? <Pill tone="info">v{plugin.version}</Pill> : null}
                            <Pill tone={plugin.hasCode ? 'warn' : 'muted'}>
                              {plugin.hasCode ? '含代码（不导入）' : '数据插件 · 仅参考'}
                            </Pill>
                            {plugin.existingPluginId ? <Pill tone="muted">已存在</Pill> : null}
                          </b>
                          <small>
                            {plugin.publisher ? `${plugin.publisher} · ` : ''}
                            {plugin.contributions.length} 项声明贡献
                            {plugin.contributions.length > 0
                              ? `（${plugin.contributions
                                  .slice(0, 4)
                                  .map((item) => `${item.kind}:${item.name}`)
                                  .join('、')}${plugin.contributions.length > 4 ? '…' : ''}）`
                              : ''}
                            {plugin.mcpServers.length > 0
                              ? ` · ${plugin.mcpServers.length} 个关联 MCP 服务（默认停用）`
                              : ''}
                          </small>
                          {plugin.description ? <small>{plugin.description}</small> : null}
                          {plugin.reason ? (
                            <small className={plugin.existingPluginId ? '' : 'warn'}>
                              {plugin.reason}
                            </small>
                          ) : null}
                        </div>
                      </div>
                    )
                  })}
                </div>
              </div>
            ) : null}

            {sessionCandidates.length > 0 ? (
              <div className="studio-orca-import__section">
                <div className="between">
                  <h4>Orca 历史会话</h4>
                  <small>
                    {selectionMeta(selectedSessionsCount, eligibleSessions, sessionCandidates.length)}
                  </small>
                </div>
                <div className="studio-orca-import__list" aria-label="Orca 历史会话候选">
                  {sessionCandidates.map((session) => {
                    const selected = selectedSessions.has(session.id)
                    return (
                      <div
                        key={session.id}
                        className={`studio-orca-import__item${session.eligible ? '' : ' is-disabled'}`}
                        data-orca-session={session.id}
                        data-orca-id={session.id}
                      >
                        <input
                          type="checkbox"
                          aria-label={`导入历史会话 ${session.title}`}
                          checked={selected}
                          disabled={!session.eligible || busy}
                          onChange={() => toggleSession(session.id)}
                        />
                        <History size={15} aria-hidden="true" className="studio-orca-import__icon" />
                        <div className="stack flex">
                          <b>
                            {session.title}
                            {session.provider ? <Pill tone="info">{session.provider}</Pill> : null}
                            <Pill tone="muted">
                              {session.importableMessageCount}/{session.messageCount} 条文本
                            </Pill>
                            {session.existingConversationId ? <Pill tone="muted">已导入</Pill> : null}
                          </b>
                          <small>
                            {session.workspacePath ? `工作区：${session.workspacePath}` : '工作区：未识别'}
                            {session.updatedAt ? ` · 更新于 ${formatDateTime(session.updatedAt)}` : ''}
                          </small>
                          <small>
                            只读导入用户/助手文本消息并脱敏密钥；最多导入最近 300 条，不改动 Orca 原数据库。
                          </small>
                          {session.reason ? (
                            <small className={session.existingConversationId ? '' : 'warn'}>
                              {session.reason}
                            </small>
                          ) : null}
                        </div>
                      </div>
                    )
                  })}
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
                <div className="between studio-orca-import__followup-head">
                  <h4>导入后操作</h4>
                  <div className="studio-orca-import__summary-actions">
                    {renderRescanStatusButton('followup')}
                    <button
                      type="button"
                      className="btn"
                      onClick={() => void rescanCandidates('followup')}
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
                </div>
                {renderRescanStatusDetail('followup')}
                <small className="studio-orca-import__hint">
                  导入的 MCP 服务、Bot、自动化与 SSH
                  主机需要逐项核对后手动启用或检查；每项操作完成会自动重新扫描并刷新候选状态。
                </small>
                {followUpItemCount === 0 ? (
                  <small>
                    本次导入没有需要后续启用的 MCP 服务、Bot、自动化或需要检查的 SSH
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
                          : state.success || enabled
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
                              启用后可探测或同步工具；探测与同步会连接 MCP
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
                      const profile = botProfiles[botId]
                      const modelLabel = profile?.modelId
                        ? modelCatalog[profile.modelId]?.name ?? profile.modelId
                        : ''
                      const toolLabels = (profile?.tools ?? []).map(
                        (tool) => BOT_TOOL_LABELS[tool] ?? tool,
                      )
                      const projectLabels = (profile?.projectIds ?? []).map(
                        (projectId) =>
                          projects.find((project) => project.id === projectId)?.name ?? projectId,
                      )
                      const missing = profile
                        ? [
                            !profile.modelId ? '未选择模型' : '',
                            toolLabels.length === 0 ? '未授权工具' : '',
                            projectLabels.length === 0 ? '未关联项目' : '',
                          ].filter(Boolean)
                        : []
                      const pendingAutomations = pendingAutomationsForBot(detection, result.name)
                      const rowState = state.busy
                        ? 'busy'
                        : state.error
                          ? 'error'
                          : state.success || enabled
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
                            <small role={enabled && state.success ? 'status' : undefined}>
                              {enabled
                                ? state.success ||
                                  '模型、授权工具与项目范围见下方；关联自动化会随重新扫描更新。'
                                : '默认停用；请核对模型、工具与项目范围后手动启用。启用后会自动重新扫描，关联自动化会变为可导入候选。'}
                            </small>
                            {profile ? (
                              <dl className="studio-orca-import__facts" data-orca-bot-details>
                                <div>
                                  <dt>模型</dt>
                                  <dd className={modelLabel ? '' : 'warn'}>
                                    {modelLabel || '未选择'}
                                  </dd>
                                </div>
                                <div>
                                  <dt>授权工具</dt>
                                  <dd className={toolLabels.length > 0 ? '' : 'warn'}>
                                    {toolLabels.join('、') || '未授权'}
                                  </dd>
                                </div>
                                <div>
                                  <dt>项目</dt>
                                  <dd className={projectLabels.length > 0 ? '' : 'warn'}>
                                    {projectLabels.join('、') || '未关联'}
                                  </dd>
                                </div>
                              </dl>
                            ) : (
                              <small>正在读取已导入 Bot 的模型、工具与项目配置…</small>
                            )}
                            {missing.length > 0 ? (
                              <small className="warn">
                                配置缺项：{missing.join('、')}。可先打开编辑补齐，再启用。
                              </small>
                            ) : null}
                            {pendingAutomations.length > 0 && !enabled ? (
                              <small className="warn">
                                有 {pendingAutomations.length} 个自动化等待此 Bot
                                启用：{pendingAutomations.map((item) => item.name).join('、')}
                                ；启用后会自动重新扫描并勾选可导入项。
                              </small>
                            ) : null}
                            <div className="row" style={{ flexWrap: 'wrap' }}>
                              {!enabled ? (
                                <button
                                  type="button"
                                  className="btn"
                                  onClick={() => void enableBot(result)}
                                  disabled={Boolean(state.busy)}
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
                                  {state.busy === 'enable' ? '启用中…' : '启用 Bot'}
                                </button>
                              ) : null}
                              <button
                                type="button"
                                className="btn"
                                onClick={() =>
                                  actions.openSettings('bots', {
                                    selected: botId,
                                    name: result.name,
                                  })
                                }
                                data-orca-followup-action="edit-bot"
                              >
                                编辑 Bot
                              </button>
                            </div>
                            {state.error ? (
                              <small className="warn" role="alert">
                                {state.error}
                              </small>
                            ) : null}
                          </div>
                        </div>
                      )
                    })}

                    {importedAutomationResults.map((result) => {
                      const automationId = result.automationId!
                      const key = `automation:${automationId}`
                      const state = followUp[key] ?? {}
                      const enabled = Boolean(automationEnabled[automationId])
                      const item = automationItems[automationId]
                      const ownerTarget = item
                        ? targets.find(
                            (target) =>
                              target.kind === item.owner.kind &&
                              target.id === item.owner.id &&
                              target.version === item.owner.version,
                          )
                        : null
                      const ownerProfile =
                        item?.owner.kind === 'bot' ? botProfiles[item.owner.id] : undefined
                      const ownerMissing = Boolean(item && !ownerTarget && !ownerProfile)
                      const ownerLabel = item
                        ? ownerMissing
                          ? ''
                          : ownerTarget?.name ??
                            ownerProfile?.name ??
                            `${item.owner.kind}:${item.owner.id}`
                        : ''
                      const projectLabels = (item?.projectIds ?? []).map(
                        (projectId) =>
                          projects.find((project) => project.id === projectId)?.name ?? projectId,
                      )
                      const nextRunLabel = item?.nextRunAt
                        ? formatDateTime(item.nextRunAt)
                        : item?.schedule === 'manual'
                          ? '仅手动运行'
                          : '启用后计算'
                      const missing = item
                        ? [
                            !ownerLabel ? '未关联执行者' : '',
                            projectLabels.length === 0 ? '未关联项目' : '',
                            !item.timeZone ? '未设置时区' : '',
                          ].filter(Boolean)
                        : []
                      const rowState = state.busy
                        ? 'busy'
                        : state.error
                          ? 'error'
                          : state.success || enabled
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
                            <small role={enabled && state.success ? 'status' : undefined}>
                              {enabled
                                ? state.success ||
                                  '执行 Bot、项目、时区与下次执行见下方；自动触发取决于全局定时调度。'
                                : '默认停用；请核对关联 Bot、项目与触发时间后手动启用。启用后调度才会生效。'}
                            </small>
                            {item ? (
                              <dl className="studio-orca-import__facts" data-orca-automation-details>
                                <div>
                                  <dt>执行 Bot</dt>
                                  <dd className={ownerLabel ? '' : 'warn'}>
                                    {ownerLabel || '未关联'}
                                  </dd>
                                </div>
                                <div>
                                  <dt>项目</dt>
                                  <dd className={projectLabels.length > 0 ? '' : 'warn'}>
                                    {projectLabels.join('、') || '未关联'}
                                  </dd>
                                </div>
                                <div>
                                  <dt>时区</dt>
                                  <dd className={item.timeZone ? '' : 'warn'}>
                                    {item.timeZone || '未设置'}
                                  </dd>
                                </div>
                                <div>
                                  <dt>下次执行</dt>
                                  <dd>{nextRunLabel}</dd>
                                </div>
                              </dl>
                            ) : (
                              <small>正在读取已导入自动化的执行者、项目、时区与下次执行时间…</small>
                            )}
                            {missing.length > 0 ? (
                              <small className="warn">
                                配置缺项：{missing.join('、')}。可先打开自动化补齐，再启用。
                              </small>
                            ) : null}
                            <div className="row" style={{ flexWrap: 'wrap' }}>
                              {!enabled ? (
                                <button
                                  type="button"
                                  className="btn"
                                  onClick={() => void enableAutomation(result)}
                                  disabled={Boolean(state.busy)}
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
                                  {state.busy === 'enable' ? '启用中…' : '启用自动化'}
                                </button>
                              ) : null}
                              <button
                                type="button"
                                className="btn"
                                onClick={() =>
                                  actions.openPage(
                                    'automations',
                                    `#/automations?selected=${encodeURIComponent(automationId)}`,
                                  )
                                }
                                data-orca-followup-action="edit-automation"
                              >
                                打开自动化
                              </button>
                            </div>
                            {state.error ? (
                              <small className="warn" role="alert">
                                {state.error}
                              </small>
                            ) : null}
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
                                {tested ? '连接检查通过' : '待检查'}
                              </Pill>
                            </b>
                            <small>请手动检查 SSH 连接并核对主机指纹；检查会连接远端主机。</small>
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
                                {state.busy === 'test' ? '检查中…' : '检查 SSH 连接'}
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

            {eligibleTotal > 0 ? (
              <div className="studio-orca-import__actions">
                <small>
                  已选 {selectedCount}/{eligibleTotal} · 导入 {selectedCount} 项
                </small>
                <button
                  type="button"
                  className="btn primary"
                  onClick={() => void runImport()}
                  disabled={busy || selectedCount === 0}
                >
                  {busy ? (
                    <Loader2 size={14} className="page-spin" aria-hidden="true" />
                  ) : (
                    <Download size={14} aria-hidden="true" />
                  )}
                  {busy ? `正在导入 ${selectedCount} 项…` : `导入 ${selectedCount} 项`}
                </button>
              </div>
            ) : null}
          </>
        ) : null}
      </div>
    </PrefSection>
  )
}

export default OrcaImportSettings
