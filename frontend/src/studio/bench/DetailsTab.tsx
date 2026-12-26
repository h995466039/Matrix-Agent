import { useState } from 'react'
import {
  AlertTriangle,
  Info,
  KeyRound,
  LoaderCircle,
  MessageCircle,
  PanelRight,
  RefreshCw,
  ShieldCheck,
  Users,
  Wrench,
} from 'lucide-react'
import type { ConversationProjection } from '../../types'
import {
  newIdempotencyKey,
  performConversationAction,
  p1ErrorMessage,
} from '../../features/studio/p1/p1Api'
import { useProjects, useStudio, useStudioActions } from '../store'
import { findTarget, pickDefaultTarget } from '../types'
import {
  conversationTargetIdentity,
  findTargetByIdentity,
} from '../conversation/targetIdentity'
import TargetProfileSection from './TargetProfileSection'
import ProjectActionsPanel from '../tools/ProjectActionsPanel'
import { RunControls } from '../views/SharedBits'
import TakeoverControls from '../conversation/TakeoverControls'
import {
  deliveryStateLabel,
  deliveryStateTone,
  formatDateTime,
  isReadOnlyConversation,
  jointStateLabel,
  jointStateTone,
  memberStateLabel,
  planStateLabel,
  planStateTone,
  shortId,
  sortedAttempts,
} from '../views/viewUtils'

export interface BenchPaneProps {
  projection: ConversationProjection | null
  conversationId: string | null
  onChanged: () => void
}

export default function DetailsTab({ projection, conversationId, onChanged }: BenchPaneProps) {
  const { codeOf, nameOf } = useProjects()
  const loading = useStudio((state) => (conversationId ? Boolean(state.projectionLoading[conversationId]) : false))
  const activeTab = useStudio((state) => state.activeTab)
  const activeDraft = useStudio((state) => (state.activeTab ? (state.drafts[state.activeTab] ?? null) : null))
  const targets = useStudio((state) => state.targets)
  const projects = useStudio((state) => state.projects)
  const actions = useStudioActions()
  const [busyJob, setBusyJob] = useState<string | null>(null)
  const [jobError, setJobError] = useState<string | null>(null)

  if (!conversationId) {
    const target = findTarget(targets, activeDraft?.targetKey) ?? pickDefaultTarget(targets)
    const draftProjects = (activeDraft?.projectIds ?? [])
      .map((id) => projects.find((project) => project.id === id))
      .filter((project): project is NonNullable<typeof project> => Boolean(project))
    const draftText = (activeDraft?.body ?? '').trim()
    const profileTarget = target && (target.kind === 'bot' || target.kind === 'agent')
    return (
      <div className="bench-pane bench-details">
        <TargetProfileSection target={target} />

        {!profileTarget ? (
          <section className="bench-section">
            <header className="bench-section-head">
              <h3>
                <MessageCircle size={14} />
                会话详情
              </h3>
              <span className="bench-muted">{activeTab ? '新会话草稿' : '等待会话'}</span>
            </header>
            {target ? (
              <div className="bench-overview-title">
                <strong>{target.name}</strong>
                <p className="bench-note bench-muted">{target.bio || '当前收件对象尚未填写说明。'}</p>
                <span className="bench-tags">
                  {target.harness ? <span className="bench-tag bench-tag--info">{target.harness}</span> : null}
                  {target.routes.includes('reply') || target.routes.length === 0 ? (
                    <span className="bench-tag bench-tag--idle">可对话</span>
                  ) : null}
                  {target.routes.includes('task') ? <span className="bench-tag bench-tag--lilac">可工程任务</span> : null}
                </span>
              </div>
            ) : (
              <p className="bench-muted bench-note">发送第一条消息后，这里会显示会话概览、成员、权限与执行状态。</p>
            )}
          </section>
        ) : null}

        <section className="bench-section">
          <header className="bench-section-head">
            <h3>项目范围</h3>
            <span className="bench-muted">{draftProjects.length ? `${draftProjects.length} 个项目` : '尚未选择'}</span>
          </header>
          {draftProjects.length > 0 ? (
            <ul className="bench-member-list">
              {draftProjects.map((project) => (
                <li key={project.id}>
                  <span className="bench-avatar">{project.code.slice(0, 2).toUpperCase()}</span>
                  <div className="bench-stack">
                    <strong>{project.name || project.code}</strong>
                    <small className="bench-muted">
                      {project.code}
                      {project.branch ? ` · ${project.branch}` : ''}
                    </small>
                  </div>
                </li>
              ))}
            </ul>
          ) : (
            <p className="bench-muted bench-note">未绑定项目；可以直接问答，或在输入栏「添加项目」后开始工程任务。</p>
          )}
        </section>

        <section className="bench-section">
          <header className="bench-section-head">
            <h3>当前草稿</h3>
            <span className="bench-muted">{draftText ? `${draftText.length} 字` : '空'}</span>
          </header>
          {draftText ? (
            <p className="bench-draft-preview">{draftText.slice(0, 220)}{draftText.length > 220 ? '…' : ''}</p>
          ) : (
            <p className="bench-muted bench-note">还没有草稿内容。发送后会在这里汇总当前回合、方案、交付与成员状态。</p>
          )}
        </section>

        <p className="bench-footnote">
          <Info size={12} />
          工作台数据来自当前会话投影；展开导航可随时切换到 Diff、文件、轨迹、检查或工具。
        </p>
      </div>
    )
  }

  if (!projection) {
    return (
      <div className="bench-pane">
        <div className="bench-empty">
          <span className="bench-empty-icon">
            {loading ? <LoaderCircle size={20} className="bench-spin" /> : <PanelRight size={20} />}
          </span>
          <strong>{loading ? '正在读取会话投影…' : '尚未读取到会话投影'}</strong>
          <p>工作台会在投影就绪后显示会话状态、成员、权限与快捷操作。</p>
          <button type="button" className="bench-btn" onClick={() => void actions.refreshProjection(conversationId)}>
            <RefreshCw size={13} />
            刷新投影
          </button>
        </div>
      </div>
    )
  }

  const conversation = projection.conversation
  const targetIdentity = conversationTargetIdentity(null, projection)
  const currentTarget = findTargetByIdentity(targets, targetIdentity)
  const plan = projection.plan ?? null
  const delivery = projection.currentDelivery ?? null
  const members = projection.members ?? []
  const permissions = projection.studio?.permissions ?? []
  const pendingReasons = projection.studio?.pendingReasons ?? []
  const retryableJobs = projection.retryableJobs ?? []
  const decisions = projection.decisions ?? []
  const recovery = projection.recovery ?? []
  const active = sortedAttempts(projection.attempts).filter(
    (attempt) => attempt.outcome === 'pending' || (projection.activeAttemptIds ?? []).includes(attempt.id),
  )
  const busyJobRunning = busyJob !== null
  const viewReadOnly = isReadOnlyConversation(projection)
  const groupRoom = projection.studio?.group ?? null

  const codeFor = (projectId: string): string =>
    members.find((member) => member.projectId === projectId)?.projectCode ??
    codeOf(projectId) ??
    shortId(projectId, 6)

  const nameFor = (projectId: string): string =>
    members.find((member) => member.projectId === projectId)?.projectName ??
    nameOf(projectId) ??
    codeFor(projectId)

  const retryJob = (job: (typeof retryableJobs)[number]) => {
    if (busyJobRunning || viewReadOnly) return
    setBusyJob(job.id)
    setJobError(null)
    void performConversationAction(
      conversationId,
      {
        action: 'retry_job',
        jobId: job.id,
        kind: job.kind,
        expectedConversationRevision: conversation.revision,
      },
      newIdempotencyKey('retry-job'),
    )
      .then(() => {
        actions.showToast('任务已重新排队', job.label || job.id, 'ok')
        onChanged()
      })
      .catch((caught) => {
        const message = p1ErrorMessage(caught, 'zh')
        setJobError(message)
        actions.showToast('重试任务失败', message, 'error')
        onChanged()
      })
      .finally(() => setBusyJob(null))
  }

  return (
    <div className="bench-pane bench-details">
      {jobError ? <div className="bench-error"><span>{jobError}</span></div> : null}

      {groupRoom ? (
        <section className="bench-section" data-group-room-details>
          <header className="bench-section-head">
            <h3>
              <Users size={14} />
              Bot 群聊成员
            </h3>
            <span className="bench-muted">{groupRoom.members.length} 个成员</span>
          </header>
          <ul className="bench-member-list">
            {groupRoom.members.map((member) => (
              <li
                key={member.profileId}
                className={member.enabled ? undefined : 'bench-member--disabled'}
              >
                <span className="bench-avatar">{member.name.slice(0, 1).toUpperCase() || 'B'}</span>
                <div className="bench-stack">
                  <strong>{member.name}</strong>
                  <small className="bench-muted">
                    {member.enabled ? member.bio || 'Bot 成员' : '已停用或不可用'}
                  </small>
                </div>
              </li>
            ))}
          </ul>
          <p className="bench-muted bench-note">
            输入 @成员名 指定回应；不 @ 时由首位可用成员回答，Bot 回复中的 @ 会自动交棒，最多{' '}
            {groupRoom.maxHops} 跳。
          </p>
        </section>
      ) : null}

      <TargetProfileSection
        target={currentTarget}
        identity={targetIdentity}
        heading={groupRoom ? '当前 Bot 资料' : undefined}
      />

      <section className="bench-section">
        <header className="bench-section-head">
          <h3>会话概览</h3>
          <span className="bench-muted">r{conversation.revision}</span>
        </header>
        <div className="bench-overview-title">
          <strong>{conversation.title || '未命名会话'}</strong>
          <span className="bench-tags">
            <span className={`bench-tag bench-tag--${conversation.state === 'active' ? 'ok' : conversation.state === 'paused' ? 'warn' : 'idle'}`}>
              {conversation.state === 'active'
                ? '进行中'
                : conversation.state === 'paused'
                  ? '已暂缓'
                  : conversation.state === 'canceled'
                    ? '已取消'
                    : '已归档'}
            </span>
            <span className="bench-tag bench-tag--info">{projection.phaseLabel || projection.phase}</span>
            {conversation.kind === 'team' ? <span className="bench-tag bench-tag--lilac">团队</span> : null}
          </span>
        </div>

        <dl className="bench-kv">
          <div>
            <dt>会话 ID</dt>
            <dd className="bench-mono" title={conversation.id}>
              {conversation.id}
            </dd>
          </div>
          <div>
            <dt>当前回合</dt>
            <dd className="bench-mono">{conversation.activeMissionId ? shortId(conversation.activeMissionId, 16) : '—'}</dd>
          </div>
          <div>
            <dt>方案</dt>
            <dd>
              {plan ? (
                <span className="bench-row bench-wrap">
                  <span className="bench-tag bench-tag--info">v{plan.version}</span>
                  <span className={`bench-tag bench-tag--${planStateTone(plan.state) === 'ok' ? 'ok' : planStateTone(plan.state) === 'active' ? 'info' : planStateTone(plan.state) === 'warn' ? 'warn' : 'idle'}`}>
                    {planStateLabel(plan.state)}
                  </span>
                  <span className="bench-muted">{plan.authorized ? '已授权' : '未授权'}</span>
                </span>
              ) : (
                <span className="bench-muted">尚无方案</span>
              )}
            </dd>
          </div>
          <div>
            <dt>当前交付</dt>
            <dd>
              {delivery ? (
                <span className="bench-row bench-wrap">
                  <span className={`bench-tag bench-tag--${deliveryStateTone(delivery.state) === 'ok' ? 'ok' : deliveryStateTone(delivery.state) === 'warn' ? 'warn' : deliveryStateTone(delivery.state) === 'error' ? 'error' : 'idle'}`}>
                    {deliveryStateLabel(delivery.state)}
                  </span>
                  <span className="bench-muted">v{delivery.revision}</span>
                </span>
              ) : (
                <span className="bench-muted">尚无交付</span>
              )}
            </dd>
          </div>
          <div>
            <dt>调度</dt>
            <dd>
              {projection.activeHoldId ? (
                <span className="bench-row">
                  <span className="bench-tag bench-tag--warn">已暂缓</span>
                  <span className="bench-muted ellipsis" title={projection.dispatchControl?.reason || ''}>
                    {projection.dispatchControl?.reason || projection.activeHoldId}
                  </span>
                </span>
              ) : (
                <span className="bench-muted">{projection.dispatchControl?.reason || '正常调度'}</span>
              )}
            </dd>
          </div>
          <div>
            <dt>联调</dt>
            <dd>
              {projection.jointTest ? (
                <span className={`bench-tag bench-tag--${jointStateTone(projection.jointTest.state) === 'ok' ? 'ok' : jointStateTone(projection.jointTest.state) === 'error' ? 'error' : jointStateTone(projection.jointTest.state) === 'active' ? 'info' : 'idle'}`}>
                  {jointStateLabel(projection.jointTest.state)}
                </span>
              ) : (
                <span className="bench-muted">未配置</span>
              )}
            </dd>
          </div>
          <div>
            <dt>创建时间</dt>
            <dd>{formatDateTime(conversation.createdAt) || '—'}</dd>
          </div>
          <div>
            <dt>更新时间</dt>
            <dd>{formatDateTime(conversation.updatedAt) || '—'}</dd>
          </div>
        </dl>
      </section>

      <section className="bench-section">
        <header className="bench-section-head">
          <h3>
            <ShieldCheck size={14} />
            会话控制
          </h3>
          <span className="bench-muted">{active.length ? `${active.length} 路在途尝试` : '无在途尝试'}</span>
        </header>
        <RunControls projection={projection} conversationId={conversationId} onChanged={onChanged} compact />
      </section>

      <TakeoverControls
        projection={projection}
        conversationId={conversationId}
        onChanged={onChanged}
      />

      <section className="bench-section">
        <header className="bench-section-head">
          <h3>
            <Users size={14} />
            成员
          </h3>
          <span className="bench-muted">{members.length} 个</span>
        </header>
        {members.length === 0 ? (
          <p className="bench-muted bench-note">尚未有项目成员。</p>
        ) : (
          <ul className="bench-member-list">
            {members.map((member) => (
              <li key={member.id}>
                <span className="bench-avatar">{shortId(member.projectCode || member.projectName || '?', 2).toUpperCase()}</span>
                <div className="bench-stack">
                  <strong>
                    {member.displayName}
                    <span className="bench-muted"> · {member.roleLabel}</span>
                  </strong>
                  <small className="bench-muted">
                    {member.projectCode} · {member.projectName}
                    {member.customAgentId ? ` · agent ${shortId(member.customAgentId, 10)}` : ''}
                  </small>
                </div>
                <span className={`bench-tag ${member.state === 'active' || member.state === 'working' || member.state === 'running' ? 'bench-tag--ok' : 'bench-tag--idle'}`}>
                  {memberStateLabel(member.state)}
                </span>
              </li>
            ))}
          </ul>
        )}
      </section>

      <section className="bench-section">
        <header className="bench-section-head">
          <h3>
            <KeyRound size={14} />
            权限范围
          </h3>
          <span className="bench-muted">{permissions.length} 项</span>
        </header>
        {permissions.length === 0 ? (
          <p className="bench-muted bench-note">
            {projection.studio ? '当前没有显式授权范围（只读或尚未授权）。' : '投影未附带 Studio 权限信息。'}
          </p>
        ) : (
          <ul className="bench-permission-list">
            {permissions.map((permission, index) => (
              <li key={`${permission.projectId}-${index}`}>
                <div className="bench-row bench-wrap">
                  <span className="bench-code-chip">{codeFor(permission.projectId)}</span>
                  <strong>{nameFor(permission.projectId)}</strong>
                  <span className={`bench-tag ${permission.access === 'write' ? 'bench-tag--warn' : 'bench-tag--info'}`}>
                    {permission.access === 'write' ? '可写' : '只读'}
                  </span>
                  {permission.planId ? <span className="bench-muted">方案 {shortId(permission.planId, 10)}</span> : null}
                </div>
                {permission.allowedPaths?.length ? (
                  <div className="bench-path-chips">
                    {permission.allowedPaths.slice(0, 8).map((path) => (
                      <code key={path} title={path}>
                        {path}
                      </code>
                    ))}
                    {permission.allowedPaths.length > 8 ? (
                      <span className="bench-muted">+{permission.allowedPaths.length - 8}</span>
                    ) : null}
                  </div>
                ) : null}
                {permission.reason ? <small className="bench-muted">{permission.reason}</small> : null}
              </li>
            ))}
          </ul>
        )}
      </section>

      {pendingReasons.length > 0 || decisions.length > 0 || recovery.length > 0 || retryableJobs.length > 0 ? (
        <section className="bench-section">
          <header className="bench-section-head">
            <h3>
              <AlertTriangle size={14} />
              待处理
            </h3>
            <span className="bench-muted">注意力</span>
          </header>
          <div className="bench-row bench-wrap bench-attention-tags">
            {pendingReasons.map((reason) => (
              <span key={reason} className="bench-tag bench-tag--warn">
                {reason === 'authorize'
                  ? '待授权'
                  : reason === 'decision'
                    ? '待决定'
                    : reason === 'failure'
                      ? '有失败'
                      : reason === 'recovery'
                        ? '待恢复核对'
                        : reason === 'delivery'
                          ? '待签收'
                          : reason}
              </span>
            ))}
            {decisions.length > 0 ? <span className="bench-tag bench-tag--info">{decisions.length} 项待决定</span> : null}
            {recovery.length > 0 ? <span className="bench-tag bench-tag--error">{recovery.length} 项恢复核对</span> : null}
          </div>

          {retryableJobs.length > 0 ? (
            <ul className="bench-job-list">
              {retryableJobs.map((job) => (
                <li key={job.id}>
                  <div className="bench-stack">
                    <strong>
                      {job.label || job.kind}
                      <span className="bench-tag bench-tag--error bench-inline-tag">{job.state}</span>
                    </strong>
                    {job.error ? <small className="bench-warn">{job.error}</small> : null}
                    <small className="bench-muted">
                      {job.kind} · {shortId(job.id, 12)} · {formatDateTime(job.updatedAt)}
                    </small>
                  </div>
                  <button
                    type="button"
                    className="bench-btn bench-btn--sm"
                    onClick={() => retryJob(job)}
                    disabled={busyJobRunning || viewReadOnly}
                    title={
                      viewReadOnly
                        ? '历史回放/只读状态下不可重试后台任务'
                        : busyJobRunning
                          ? '正在重试其他任务'
                          : '重新排队该后台任务'
                    }
                  >
                    {busyJob === job.id ? <LoaderCircle size={13} className="bench-spin" /> : <RefreshCw size={13} />}
                    重试
                  </button>
                </li>
              ))}
            </ul>
          ) : null}
        </section>
      ) : null}

      <section className="bench-section">
        <header className="bench-section-head">
          <h3>
            <Wrench size={14} />
            项目操作
          </h3>
          <span className="bench-muted">由项目工具面板提供</span>
        </header>
        <div className="bench-embed">
          <ProjectActionsPanel conversationId={conversationId} onChanged={onChanged} />
        </div>
      </section>

      <p className="bench-footnote">
        <Info size={12} />
        数据来自当前会话投影；操作后会刷新投影与事件流。
      </p>
    </div>
  )
}
