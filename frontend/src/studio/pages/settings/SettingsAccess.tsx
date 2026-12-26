import { useCallback, useEffect, useState } from 'react'
import { Boxes, ExternalLink, Library, Plug, RefreshCw, Shield } from 'lucide-react'
import { p2Api } from '../../../features/studio/p2/p2Api'
import { useActiveProjection, useStudio, useStudioActions } from '../../store'
import { errorText, isDraftKey, type StudioPage } from '../../types'
import { Pill, PrefRow, PrefSection } from '../ui'
import { useSettingsGuard } from './settingsGuard'

interface LibrarySummary {
  loading: boolean
  conversationId: string | null
  skillsTotal: number | null
  skillsAvailable: number | null
  skillsError: string | null
  mcpTotal: number | null
  mcpEnabled: number | null
  mcpTools: number | null
  mcpError: string | null
}

function emptySummary(): LibrarySummary {
  return {
    loading: false,
    conversationId: null,
    skillsTotal: null,
    skillsAvailable: null,
    skillsError: null,
    mcpTotal: null,
    mcpEnabled: null,
    mcpTools: null,
    mcpError: null,
  }
}

export function AccessSettings() {
  const actions = useStudioActions()
  const { guard } = useSettingsGuard()
  const projects = useStudio((s) => s.projects)
  const spaces = useStudio((s) => s.spaces)
  const capabilities = useStudio((s) => s.capabilities)
  const activeTab = useStudio((s) => s.activeTab)
  const activeProjectFilter = useStudio((s) => s.activeProjectFilter)
  const projection = useActiveProjection()
  const conversationId = activeTab && !isDraftKey(activeTab) ? activeTab : null

  const [reloadToken, setReloadToken] = useState(0)
  const [summary, setSummary] = useState<LibrarySummary>(emptySummary)
  const refreshSummary = useCallback(() => setReloadToken((token) => token + 1), [])

  useEffect(() => {
    let cancelled = false
    if (!conversationId) {
      setSummary(emptySummary())
      return
    }
    setSummary((prev) => ({
      ...prev,
      loading: true,
      conversationId,
      skillsError: null,
      mcpError: null,
    }))
    void (async () => {
      const [skillsResult, mcpResult] = await Promise.allSettled([
        p2Api.listSkills(conversationId),
        p2Api.listMcpServers(conversationId),
      ])
      if (cancelled) return
      const skills = skillsResult.status === 'fulfilled' ? skillsResult.value.items ?? [] : null
      const servers = mcpResult.status === 'fulfilled' ? mcpResult.value.items ?? [] : null
      setSummary({
        loading: false,
        conversationId,
        skillsTotal: skills ? skills.length : null,
        skillsAvailable: skills
          ? skills.filter((item) => item.enabled && item.available !== false).length
          : null,
        skillsError: skillsResult.status === 'rejected' ? errorText(skillsResult.reason) : null,
        mcpTotal: servers ? servers.length : null,
        mcpEnabled: servers
          ? servers.filter((item) => item.enabled && item.available !== false).length
          : null,
        mcpTools: servers
          ? servers.reduce(
              (total, server) =>
                total + (server.tools ?? []).filter((tool) => tool.allowed).length,
              0,
            )
          : null,
        mcpError: mcpResult.status === 'rejected' ? errorText(mcpResult.reason) : null,
      })
    })()
    return () => {
      cancelled = true
    }
  }, [conversationId, reloadToken])

  const projectName = (projectId: string) =>
    projects.find((project) => project.id === projectId)?.name ?? projectId
  const projectCode = (projectId: string) =>
    projects.find((project) => project.id === projectId)?.code ?? projectId

  const openGuardedPage = (page: StudioPage) => {
    guard(() => actions.openPage(page))
  }

  const filterSessionsByProject = (code: string) => {
    guard(
      () => {
        actions.setProjectFilter(code)
        actions.closePage()
      },
      { detail: `关闭设置后，会话列表将筛选项目 ${code}。` },
    )
  }

  const members = projection?.members ?? []
  const permissions = projection?.studio?.permissions ?? []
  const features = capabilities?.features
  const staleSummary = summary.conversationId !== conversationId
  const summaryBusy = summary.loading || staleSummary

  const skillsDescription = !conversationId
    ? '需要打开一个会话才能统计当前可用技能'
    : summaryBusy
      ? '正在统计当前会话可用技能…'
      : summary.skillsError
        ? `无法读取技能统计：${summary.skillsError}`
        : summary.skillsTotal !== null
          ? `共 ${summary.skillsTotal} 个技能 · 当前会话可用 ${summary.skillsAvailable ?? 0} 个`
          : '无法读取技能统计，请稍后重试'

  const mcpDescription = !conversationId
    ? '需要打开一个会话才能统计 MCP 工具'
    : summaryBusy
      ? '正在读取 MCP 服务器…'
      : summary.mcpError
        ? `无法读取 MCP 服务器：${summary.mcpError}`
        : summary.mcpTotal !== null
          ? `${summary.mcpEnabled ?? 0} / ${summary.mcpTotal} 个可用 · 已授权 ${summary.mcpTools ?? 0} 个工具`
          : '无法读取 MCP 服务器，请稍后重试'

  return (
    <>
      <section>
        <h3>当前会话</h3>
        <div className="pref-group">
          {projection ? (
            <>
              <PrefRow
                label={projection.conversation.title || projection.conversation.id}
                description={`会话 ${projection.conversation.id} · 修订 ${projection.conversation.revision} · ${projection.phaseLabel || projection.phase}`}
              >
                <Pill tone="info">活动会话</Pill>
              </PrefRow>
              {permissions.length === 0 ? (
                <PrefRow
                  label="项目权限"
                  description={
                    members.length
                      ? '当前没有限定写入授权，成员仅作只读上下文。'
                      : '当前会话尚未关联项目，消息仅使用对话内容。'
                  }
                >
                  <Pill tone="muted">只读上下文</Pill>
                </PrefRow>
              ) : (
                permissions.map((permission) => (
                  <PrefRow
                    key={`${permission.projectId}-${permission.planId ?? 'none'}`}
                    label={`${projectName(permission.projectId)} / ${projectCode(permission.projectId)}`}
                    description={[
                      permission.access === 'write' ? '限定写入' : '只读',
                      permission.allowedPaths?.length
                        ? `允许路径：${permission.allowedPaths.join('、')}`
                        : '',
                      permission.reason,
                    ]
                      .filter(Boolean)
                      .join(' · ')}
                  >
                    <Pill tone={permission.access === 'write' ? 'ok' : 'muted'}>
                      {permission.access === 'write' ? '限定写入' : '只读'}
                    </Pill>
                  </PrefRow>
                ))
              )}
              {members.map((member) => (
                <PrefRow
                  key={member.id}
                  label={`${member.projectName || projectName(member.projectId)} / ${member.projectCode || projectCode(member.projectId)}`}
                  description={[
                    member.displayName || member.roleLabel || '成员',
                    member.roleLabel && member.displayName !== member.roleLabel ? member.roleLabel : '',
                    member.state,
                  ]
                    .filter(Boolean)
                    .join(' · ')}
                >
                  <Pill tone="muted">{member.projectCode || '成员'}</Pill>
                </PrefRow>
              ))}
            </>
          ) : (
            <PrefRow
              label="当前会话"
              description={
                activeTab && isDraftKey(activeTab)
                  ? '新会话尚未发送，暂无权限投影。发送后可在此核对项目范围与成员。'
                  : '没有活动会话；打开一个会话后可查看项目、成员与写入权限。'
              }
            >
              <Pill tone="muted">{activeTab && isDraftKey(activeTab) ? '草稿' : '无会话'}</Pill>
            </PrefRow>
          )}
        </div>
      </section>

      <div className="settings-access-toolbar">
        <p className="page-muted">
          {conversationId
            ? '技能与 MCP 统计基于当前会话实时读取。'
            : '打开一个会话后可刷新技能与 MCP 统计。'}
        </p>
        <button
          type="button"
          className="btn"
          disabled={!conversationId || summary.loading}
          onClick={refreshSummary}
        >
          <RefreshCw
            size={14}
            aria-hidden="true"
            className={summary.loading ? 'page-spin' : undefined}
          />
          {summary.loading ? '刷新中…' : '刷新统计'}
        </button>
      </div>

      <PrefSection title="技能与外部连接">
        <PrefRow label="Skills" description={skillsDescription}>
          <div className="row settings-access-actions">
            {conversationId && summary.skillsError ? (
              <button type="button" className="btn" onClick={refreshSummary}>
                <RefreshCw size={14} aria-hidden="true" />
                重试
              </button>
            ) : null}
            <button
              type="button"
              className="btn"
              onClick={() => openGuardedPage('library')}
            >
              <Library size={14} aria-hidden="true" />
              管理技能
            </button>
          </div>
        </PrefRow>
        <PrefRow label="MCP 服务器" description={mcpDescription}>
          <div className="row settings-access-actions">
            {conversationId && summary.mcpError ? (
              <button type="button" className="btn" onClick={refreshSummary}>
                <RefreshCw size={14} aria-hidden="true" />
                重试
              </button>
            ) : null}
            <button
              type="button"
              className="btn"
              onClick={() => openGuardedPage('library')}
            >
              <Plug size={14} aria-hidden="true" />
              管理服务器
            </button>
          </div>
        </PrefRow>
        <PrefRow
          label="协作空间"
          description={`已登记 ${spaces.length} 个空间 · ${projects.length} 个项目；绑定空间会同步会话成员与工作树。`}
        >
          <button type="button" className="btn" onClick={() => openGuardedPage('spaces')}>
            <Boxes size={14} aria-hidden="true" />
            打开协作空间
          </button>
        </PrefRow>
        <PrefRow
          label="编排与自动化"
          description={
            features
              ? `工作流${features.workflows ? '可用' : '不可用'} · 自动化${features.automations ? '可用' : '不可用'} · 空间绑定${features.spaceBinding ? '可用' : '不可用'}`
              : '能力位尚未加载，可在编排与自动化页面查看实时状态。'
          }
        >
          <div className="row settings-access-actions">
            <button
              type="button"
              className="btn"
              onClick={() => openGuardedPage('orchestration')}
            >
              编排
            </button>
            <button
              type="button"
              className="btn"
              onClick={() => openGuardedPage('automations')}
            >
              自动化
            </button>
          </div>
        </PrefRow>
      </PrefSection>

      {capabilities ? (
        <PrefSection title="后端能力">
          <PrefRow
            label="Studio 协议"
            description={`协议 v${capabilities.protocol} · 目录修订 ${capabilities.catalogRevision}`}
          >
            <Pill tone="info">已连接</Pill>
          </PrefRow>
          <PrefRow
            label="安全与授权边界"
            description="写入需限定路径与方案授权；技能与 MCP 工具按会话、项目和目标解析可用性。"
          >
            <Shield size={16} aria-hidden="true" />
          </PrefRow>
        </PrefSection>
      ) : null}

      <section>
        <h3>项目范围</h3>
        <div className="pref-group">
          {projects.length === 0 ? (
            <PrefRow label="项目" description="尚未登记任何项目。">
              <small>空</small>
            </PrefRow>
          ) : (
            projects.map((project) => (
              <PrefRow
                key={project.id}
                label={
                  <span className="settings-project-name" title={`${project.name} / ${project.code}`}>
                    {project.name} / {project.code}
                  </span>
                }
                description={[
                  project.path,
                  project.branch ? `分支 ${project.branch}` : '',
                  activeProjectFilter === project.code ? '当前会话筛选' : '',
                ]
                  .filter(Boolean)
                  .join(' · ')}
              >
                <button
                  type="button"
                  className="btn settings-project-filter"
                  title={`筛选会话：${project.code}`}
                  aria-label={`筛选会话：${project.name}（${project.code}）`}
                  onClick={() => filterSessionsByProject(project.code)}
                >
                  <span className="settings-project-code">{project.code}</span>
                  <span>筛选会话</span>
                  <ExternalLink size={13} aria-hidden="true" />
                </button>
              </PrefRow>
            ))
          )}
        </div>
      </section>
    </>
  )
}
