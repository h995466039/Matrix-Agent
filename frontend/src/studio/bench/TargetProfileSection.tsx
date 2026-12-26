import { useEffect, useMemo, useState } from 'react'
import {
  Bot,
  Cpu,
  FolderGit2,
  Pencil,
  ShieldCheck,
  Sparkles,
  Wrench,
} from 'lucide-react'
import { getStudioProfile, type StudioBotTool, type StudioProfileItem } from '../../api'
import type { StudioTarget } from '../../types'
import { errorText } from '../types'
import { useStudio, useStudioActions } from '../store'
import type { ConversationTargetIdentity } from '../conversation/targetIdentity'
import { botTemplateLabel, botTemplatePreset } from '../botTemplates'

const TOOL_LABELS: Record<StudioBotTool, string> = {
  files: '读取文件',
  images: '图片输入',
  checks: '运行检查',
  preview: '预览',
  write: '写入',
}

const PERMISSION_LABELS: Record<string, string> = {
  read: '只读',
  ask: '按需审批',
  workspace: '工作区',
}

const AVAILABILITY_LABELS: Record<string, string> = {
  available: '可用',
  unavailable: '不可用',
  unknown: '待探测',
}

function modelLabelOf(profile: StudioProfileItem | null, target: StudioTarget | null): string {
  const modelId = profile?.modelId ?? target?.defaultModelId ?? null
  if (!modelId) return '跟随默认模型'
  const descriptor = target?.models?.find((model) => model.id === modelId)
  return descriptor?.name || modelId
}

export default function TargetProfileSection({
  target,
  identity,
  heading,
}: {
  target?: StudioTarget | null
  identity?: ConversationTargetIdentity | null
  heading?: string
}) {
  const actions = useStudioActions()
  const projects = useStudio((state) => state.projects)
  const kind = target?.kind ?? identity?.kind ?? null
  const targetId = target?.id ?? identity?.id ?? null
  const isProfileTarget = kind === 'bot' || kind === 'agent'
  const kindLabel = kind === 'bot' ? 'Bot' : kind === 'agent' ? 'Agent' : ''
  const [profile, setProfile] = useState<StudioProfileItem | null>(null)
  const [loading, setLoading] = useState(false)
  const [error, setError] = useState('')

  useEffect(() => {
    let cancelled = false
    setProfile(null)
    setError('')
    if (!isProfileTarget || !targetId) {
      setLoading(false)
      return
    }
    setLoading(true)
    void getStudioProfile(targetId)
      .then((result) => {
        if (!cancelled) setProfile(result.item)
      })
      .catch((caught) => {
        if (!cancelled) setError(errorText(caught))
      })
      .finally(() => {
        if (!cancelled) setLoading(false)
      })
    return () => {
      cancelled = true
    }
  }, [isProfileTarget, targetId, target?.version])

  const projectNames = useMemo(() => {
    const ids = profile?.projectIds ?? target?.projectIds ?? []
    return ids.map((projectId) => {
      const project = projects.find((entry) => entry.id === projectId)
      return project?.name || project?.code || projectId
    })
  }, [profile?.projectIds, target?.projectIds, projects])

  if (!isProfileTarget || !targetId) return null

  const name = target?.name || profile?.name || identity?.name || kindLabel
  const bio = profile?.bio || target?.bio || ''
  const tools: string[] = profile?.tools ?? target?.tools ?? []
  const enabled = profile?.enabled ?? true
  const harness = profile?.harness ?? target?.harness ?? null
  const permission = profile?.permission ?? target?.permission ?? null
  const availability = target?.availability?.state
  const template = profile?.template ?? null
  const templatePreset = botTemplatePreset(template)
  const instructions = profile?.instructions ?? null
  const routes = target?.routes ?? []
  const Icon = kind === 'bot' ? Bot : Sparkles
  const settingsSection = kind === 'bot' ? 'bots' : 'agents'

  return (
    <section
      className="bench-section bench-profile-section"
      data-target-profile={kind}
      aria-label={heading ?? `${kindLabel} 资料`}
    >
      <header className="bench-section-head">
        <h3>
          <Icon size={14} aria-hidden="true" />
          {heading ?? `${kindLabel} 资料`}
        </h3>
        <button
          type="button"
          className="bench-btn bench-btn--sm"
          onClick={() => actions.openSettings(settingsSection)}
          title={kind === 'bot' ? '在设置中编辑 Bot' : '在设置中编辑 Agent'}
        >
          <Pencil size={12} aria-hidden="true" />
          编辑{kindLabel}
        </button>
      </header>

      <div className="bench-profile-card">
        <div className="bench-profile-head">
          <span className="bench-profile-avatar" data-kind={kind} aria-hidden="true">
            <Icon size={18} />
          </span>
          <div className="bench-stack flex">
            <strong>{name}</strong>
            <small>
              {kindLabel}
              {kind === 'bot'
                ? ` · ${botTemplateLabel(template)}`
                : harness
                  ? ` · ${harness}`
                  : ''}
            </small>
          </div>
          <span className={`bench-tag ${enabled ? 'bench-tag--ok' : 'bench-tag--idle'}`}>
            {enabled ? '已启用' : '已停用'}
          </span>
        </div>

        {bio ? <p className="bench-note bench-profile-bio">{bio}</p> : null}

        <dl className="bench-kv bench-profile-kv">
          <div>
            <dt>默认模型</dt>
            <dd>
              <Cpu size={13} aria-hidden="true" />
              {modelLabelOf(profile, target ?? null)}
            </dd>
          </div>
          {kind === 'agent' ? (
            <>
              <div>
                <dt>引擎</dt>
                <dd>
                  <Wrench size={13} aria-hidden="true" />
                  {harness || '未指定'}
                  {availability ? ` · ${AVAILABILITY_LABELS[availability] ?? availability}` : ''}
                </dd>
              </div>
              <div>
                <dt>工程权限</dt>
                <dd>
                  <ShieldCheck size={13} aria-hidden="true" />
                  {permission ? PERMISSION_LABELS[permission] ?? permission : '按需审批'}
                </dd>
              </div>
            </>
          ) : (
            <>
              <div>
                <dt>模板</dt>
                <dd>{templatePreset?.label ?? (template ? botTemplateLabel(template) : '空白')}</dd>
              </div>
              <div>
                <dt>可用工具</dt>
                <dd>
                  {tools.length ? (
                    <span className="bench-profile-chips">
                      {tools.map((tool) => (
                        <span className="bench-profile-chip" key={tool}>
                          {TOOL_LABELS[tool as StudioBotTool] ?? tool}
                        </span>
                      ))}
                    </span>
                  ) : (
                    <span className="bench-muted">仅对话</span>
                  )}
                </dd>
              </div>
              <div>
                <dt>允许项目</dt>
                <dd>
                  {projectNames.length ? (
                    <span className="bench-profile-chips">
                      {projectNames.map((projectName, index) => (
                        <span className="bench-profile-chip" key={`${projectName}-${index}`}>
                          <FolderGit2 size={11} aria-hidden="true" />
                          {projectName}
                        </span>
                      ))}
                    </span>
                  ) : (
                    <span className="bench-muted">仅使用对话内容</span>
                  )}
                </dd>
              </div>
            </>
          )}
          <div>
            <dt>能力</dt>
            <dd>
              <span className="bench-profile-chips">
                {routes.includes('reply') || routes.length === 0 ? (
                  <span className="bench-profile-chip">普通回复</span>
                ) : null}
                {routes.includes('task') ? (
                  <span className="bench-profile-chip">工程任务</span>
                ) : null}
              </span>
            </dd>
          </div>
          <div>
            <dt>ID</dt>
            <dd className="bench-mono bench-profile-id" title={targetId}>
              {targetId}
            </dd>
          </div>
        </dl>

        <div className="bench-profile-prompt">
          <div className="bench-profile-prompt-head">
            <span>
              {kind === 'bot' ? '角色指令（预制 Prompt）' : '角色指令（Agent 提示词）'}
            </span>
            <small>{instructions ? `${instructions.length} 字` : '未配置'}</small>
          </div>
          {loading ? (
            <p className="bench-muted bench-note">正在读取 {kindLabel} 配置…</p>
          ) : instructions ? (
            <pre>{instructions}</pre>
          ) : (
            <p className="bench-muted bench-note">
              {kind === 'bot'
                ? '该 Bot 尚未配置角色指令，可在设置 → Bots 中选择预制模板或填写提示词。'
                : '该 Agent 尚未配置角色指令，可在设置 → Agents 中选择结构化角色提示词模板或填写提示词。'}
            </p>
          )}
          {error ? <small className="bench-warn">{error}</small> : null}
        </div>
      </div>
    </section>
  )
}
