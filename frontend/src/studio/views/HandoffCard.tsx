import { useEffect, useMemo, useState } from 'react'
import {
  AlertTriangle,
  CheckCircle2,
  Copy,
  Download,
  ExternalLink,
  FileText,
  FlaskConical,
  FolderGit2,
  GitBranch,
  GitPullRequest,
  Link2,
  Save,
  X,
  XCircle,
} from 'lucide-react'
import type { ConversationProjection, DeliveryRevision } from '../../types'
import { copyText, saveTextFile } from '../../desktop'
import { p2Api } from '../../features/studio/p2/p2Api'
import { useStudio, useStudioActions } from '../store'
import { InlineNotice, ProjectChip, SectionCard, ToneBadge } from './SharedBits'
import ForgePanel from './ForgePanel'
import {
  acceptanceStateLabel,
  acceptanceStateTone,
  attemptOutcomeLabel,
  attemptOutcomeTone,
  decisionActionLabel,
  deliveryStateLabel,
  deliveryStateTone,
  formatDateTime,
  jointStateLabel,
  shortHash,
  shortId,
} from './viewUtils'
import {
  buildHandoffFileName,
  buildHandoffMarkdown,
  buildHandoffModel,
  handoffRemoteProviderLabel,
  loadSavedIssueUrl,
  saveIssueUrlForDelivery,
  validateIssueUrl,
  type HandoffRemoteContext,
} from './handoffModel'

export interface HandoffCardProps {
  projection: ConversationProjection | null
  delivery: DeliveryRevision | null
  conversationId: string | null
}

export default function HandoffCard({ projection, delivery, conversationId }: HandoffCardProps) {
  const projects = useStudio((state) => state.projects)
  const actions = useStudioActions()
  const deliveryId = delivery?.id ?? ''
  const [issueDraft, setIssueDraft] = useState('')
  const [issueUrl, setIssueUrl] = useState<string | null>(null)
  const [issueError, setIssueError] = useState<string | null>(null)
  const [issueNotice, setIssueNotice] = useState<string | null>(null)
  const [copyState, setCopyState] = useState<'idle' | 'copied' | 'error'>('idle')
  const [actionError, setActionError] = useState<string | null>(null)
  const [remoteContexts, setRemoteContexts] = useState<Record<string, HandoffRemoteContext>>({})

  useEffect(() => {
    if (!deliveryId) {
      setIssueUrl(null)
      setIssueDraft('')
      setIssueError(null)
      setIssueNotice(null)
      return
    }
    const saved = loadSavedIssueUrl(deliveryId)
    setIssueUrl(saved)
    setIssueDraft(saved ?? '')
    setIssueError(null)
    setIssueNotice(null)
  }, [deliveryId])

  const conversationMatches =
    !conversationId ||
    !projection?.conversation?.id ||
    projection.conversation.id === conversationId
  const deliveryMatches =
    !conversationId || !delivery?.conversationId || delivery.conversationId === conversationId

  const baseModel = useMemo(
    () =>
      conversationMatches && deliveryMatches
        ? buildHandoffModel(projection, delivery, projects, issueUrl)
        : null,
    [conversationMatches, deliveryMatches, projection, delivery, projects, issueUrl],
  )
  const remoteProjectKey = useMemo(
    () =>
      (baseModel?.projects ?? [])
        .map((project) => project.projectId)
        .filter(Boolean)
        .toSorted()
        .join('|'),
    [baseModel],
  )

  useEffect(() => {
    if (!conversationId || !baseModel || !remoteProjectKey) {
      setRemoteContexts({})
      return
    }
    let cancelled = false
    const projectIds = Array.from(new Set(remoteProjectKey.split('|').filter(Boolean)))
    setRemoteContexts({})
    void Promise.all(
      projectIds.map(async (projectId) => {
        try {
          const result = await p2Api.gitRemote(conversationId, projectId)
          const context: HandoffRemoteContext = {
            remote: result.remote,
            branch: result.branch,
            localBranch: result.localBranch,
            detached: result.detached,
            head: result.head,
            upstream: result.upstream,
            hasUpstream: result.hasUpstream,
            ahead: result.ahead,
            behind: result.behind,
            hasRemote: result.hasRemote,
          }
          return [projectId, context] as const
        } catch {
          return [projectId, null] as const
        }
      }),
    ).then((entries) => {
      if (cancelled) return
      const next: Record<string, HandoffRemoteContext> = {}
      for (const [projectId, context] of entries) {
        if (context) next[projectId] = context
      }
      setRemoteContexts(next)
    })
    return () => {
      cancelled = true
    }
  }, [conversationId, baseModel, remoteProjectKey])

  const model = useMemo(
    () =>
      conversationMatches && deliveryMatches
        ? buildHandoffModel(projection, delivery, projects, issueUrl, remoteContexts)
        : null,
    [conversationMatches, deliveryMatches, projection, delivery, projects, issueUrl, remoteContexts],
  )
  const markdown = useMemo(() => (model ? buildHandoffMarkdown(model) : ''), [model])
  const fileName = useMemo(
    () => (model ? buildHandoffFileName(model) : 'handoff.md'),
    [model],
  )
  const draftValidation = useMemo(() => validateIssueUrl(issueDraft), [issueDraft])

  useEffect(() => {
    setCopyState('idle')
    setActionError(null)
  }, [markdown])

  if (!projection || !delivery || !model || !conversationMatches || !deliveryMatches) {
    return null
  }

  const handleCopy = async () => {
    try {
      await copyText(markdown)
      setCopyState('copied')
      setActionError(null)
      actions.showToast(
        '交接包已复制',
        `交付 v${model.deliveryRevision} · ${model.projects.length} 个项目`,
        'ok',
      )
    } catch {
      setCopyState('error')
      setActionError('复制失败：当前环境无法写入剪贴板，请展开 Markdown 预览手动复制。')
    }
  }

  const handleDownload = async () => {
    try {
      const saved = await saveTextFile(fileName, markdown)
      if (saved) {
        setActionError(null)
        actions.showToast('交接包已下载', fileName, 'ok')
      } else {
        actions.showToast('已取消下载', fileName, 'info')
      }
    } catch {
      setActionError('下载失败：当前环境无法保存文件，请展开 Markdown 预览手动复制。')
    }
  }

  const handleSaveIssue = () => {
    const result = saveIssueUrlForDelivery(delivery.id, issueDraft)
    if (!result.ok) {
      setIssueError(result.error ?? '链接无效，未保存。')
      setIssueNotice(null)
      return
    }
    setIssueUrl(result.url)
    setIssueDraft(result.url ?? '')
    setIssueError(null)
    setIssueNotice(
      result.url
        ? '已保存到本机浏览器，仅用于 Markdown 引用。'
        : '已清除本机保存的链接。',
    )
    actions.showToast(
      result.url ? '链接已保存到本机' : '链接已清除',
      '不会自动打开、联网或上传',
      'ok',
    )
  }

  const handleClearIssue = () => {
    const result = saveIssueUrlForDelivery(delivery.id, '')
    if (!result.ok) {
      setIssueError(result.error ?? '清除失败。')
      return
    }
    setIssueUrl(null)
    setIssueDraft('')
    setIssueError(null)
    setIssueNotice('已清除本机保存的链接。')
  }

  const handleCopyIssue = async () => {
    if (!issueUrl) return
    try {
      await copyText(issueUrl)
      actions.showToast('链接已复制', issueUrl, 'ok')
    } catch {
      setIssueError('复制链接失败，请手动选择链接复制。')
    }
  }

  const issueProblem =
    issueError ?? (issueDraft.trim() && !draftValidation.ok ? draftValidation.error : null)

  return (
    <SectionCard
      className="ev-handoff-card"
      title="交接 PR / 发布下一步"
      icon={<GitPullRequest size={15} />}
      extra={
        <ToneBadge tone={deliveryStateTone(delivery.state)}>
          交付 v{model.deliveryRevision} · {deliveryStateLabel(delivery.state)}
        </ToneBadge>
      }
      actions={
        <div className="ev-handoff-actions">
          <button
            type="button"
            className="ev-btn ev-btn--sm"
            onClick={() => void handleCopy()}
            title="复制完整 Markdown 交接包（仅写入剪贴板，不联网）"
          >
            {copyState === 'copied' ? <CheckCircle2 size={13} /> : <Copy size={13} />}
            {copyState === 'copied' ? '已复制' : '复制 Markdown'}
          </button>
          <button
            type="button"
            className="ev-btn ev-btn--sm"
            onClick={() => void handleDownload()}
            title="下载 .md 交接包文件（本地生成）"
          >
            <Download size={13} />
            下载 .md
          </button>
        </div>
      }
    >
      <InlineNotice tone="warn" icon={<AlertTriangle size={15} />}>
        <strong>签收 ≠ 合并/推送。</strong>
        <span>
          {' '}
          本卡片只整理本地交付证据与发布下一步，不会自动联网、推送分支、合并或创建 PR/Issue。
        </span>
      </InlineNotice>

      {actionError ? (
        <div className="ev-inline-error" role="alert">
          {actionError}
        </div>
      ) : null}

      <div className="ev-handoff-facts">
        <div>
          <span className="ev-field-label">交付修订 / 签收状态</span>
          <span>
            <ToneBadge tone={deliveryStateTone(delivery.state)}>
              v{model.deliveryRevision} · {deliveryStateLabel(delivery.state)}
            </ToneBadge>
          </span>
        </div>
        <div>
          <span className="ev-field-label">变更规模</span>
          <span>
            {model.fileCount} 个文件 · <b className="ev-handoff-add">+{model.additions}</b>{' '}
            <b className="ev-handoff-del">−{model.deletions}</b>
          </span>
        </div>
        <div>
          <span className="ev-field-label">验证结果</span>
          <span>
            {model.verification
              ? `${model.verification.passed} 通过 · ${model.verification.failed} 失败`
              : '交付证据未附带验证结果'}
          </span>
        </div>
        <div>
          <span className="ev-field-label">交付门禁</span>
          <span>
            {model.gate.enabled
              ? model.gate.blockers.length
                ? `${model.gate.blockers.length} 项阻塞`
                : '已启用 · 无阻塞'
              : '未启用'}
          </span>
        </div>
        <div>
          <span className="ev-field-label">联调测试</span>
          <span>
            {model.joint
              ? `${jointStateLabel(model.joint.state)}${model.joint.required ? ' · 必需' : ' · 非必需'}`
              : '未配置'}
          </span>
        </div>
        <div>
          <span className="ev-field-label">签收时间</span>
          <span>
            {model.deliveryAcceptedAt ? formatDateTime(model.deliveryAcceptedAt) : '尚未签收'}
          </span>
        </div>
      </div>

      {model.goal || model.planSummary ? (
        <p className="ev-handoff-goal">{model.goal || model.planSummary}</p>
      ) : (
        <p className="ev-muted ev-inline-empty">交付证据未附带目标或方案摘要。</p>
      )}

      <div className="ev-handoff-section">
        <div className="ev-handoff-section-head">
          <h4>源项目、分支与当前尝试提交</h4>
          <span className="ev-muted">
            {model.projects.some((project) => project.remoteInspected)
              ? '远端信息来自本地 Git 配置（只读，未 fetch/push；ahead/behind 基于本地跟踪引用）'
              : '远端 remote / PR 未记录，以下仅展示本地证据'}
          </span>
        </div>
        {model.projects.length === 0 ? (
          <p className="ev-muted ev-inline-empty">
            交付证据没有记录项目或步骤，无法展示分支与提交。请刷新交付证据后重试。
          </p>
        ) : (
          <div className="ev-handoff-projects">
            {model.projects.map((project) => (
              <article key={project.projectId || project.code} className="ev-handoff-project">
                <header className="ev-handoff-project-head">
                  <ProjectChip code={project.code} tone="blue" />
                  <strong>{project.name}</strong>
                  <span className="ev-muted">仓库 {project.repoName}</span>
                  {project.projectBranch ? (
                    <span className="ev-handoff-chip">
                      <GitBranch size={11} aria-hidden="true" />
                      项目分支 <code>{project.projectBranch}</code>
                    </span>
                  ) : null}
                </header>
                {project.path ? (
                  <div className="ev-handoff-project-path">
                    <FolderGit2 size={12} aria-hidden="true" />
                    <code title={project.path}>{project.path}</code>
                  </div>
                ) : null}
                {project.remote ? (
                  <div className="ev-handoff-step ev-handoff-remote">
                    <div className="ev-row ev-wrap">
                      <span className="ev-handoff-chip">
                        <Link2 size={11} aria-hidden="true" />
                        远端 <code>{project.remote.name}</code>
                      </span>
                      <span className="ev-handoff-chip">
                        {handoffRemoteProviderLabel(project.remote.provider)}
                      </span>
                      <span className="ev-handoff-chip">
                        <GitBranch size={11} aria-hidden="true" />
                        本地 <code>{project.remote.branch || project.projectBranch || 'HEAD'}</code>
                      </span>
                      {project.remote.upstream ? (
                        <span className="ev-handoff-chip">
                          上游 <code>{project.remote.upstream}</code>
                        </span>
                      ) : (
                        <span className="ev-handoff-chip">未设置上游</span>
                      )}
                      {project.remote.upstream &&
                      project.remote.ahead !== null &&
                      project.remote.behind !== null ? (
                        <>
                          <span className="ev-handoff-chip">领先 {project.remote.ahead}</span>
                          <span className="ev-handoff-chip">落后 {project.remote.behind}</span>
                        </>
                      ) : null}
                    </div>
                    {project.remote.url ? (
                      <div className="ev-handoff-project-path">
                        <Link2 size={12} aria-hidden="true" />
                        <code title={project.remote.url}>{project.remote.url}</code>
                      </div>
                    ) : (
                      <span className="ev-muted">远端地址为非主机 URL 或本地路径，已隐藏。</span>
                    )}
                    {project.remote.compareUrl || project.remote.newPrUrl ? (
                      <div className="ev-row ev-wrap">
                        {project.remote.compareUrl ? (
                          <a
                            className="ev-handoff-link"
                            href={project.remote.compareUrl}
                            target="_blank"
                            rel="noopener noreferrer"
                            title="仅在你点击时于新标签打开，不会自动访问或推送"
                          >
                            <ExternalLink size={12} aria-hidden="true" />
                            打开 compare（{project.remote.compareBase || 'main'}）
                          </a>
                        ) : null}
                        {project.remote.newPrUrl ? (
                          <a
                            className="ev-handoff-link"
                            href={project.remote.newPrUrl}
                            target="_blank"
                            rel="noopener noreferrer"
                            title="仅在你点击时于新标签打开；不会自动创建 PR 或推送"
                          >
                            <ExternalLink size={12} aria-hidden="true" />
                            新建 PR 页面
                          </a>
                        ) : null}
                      </div>
                    ) : (
                      <span className="ev-muted">当前远端类型或路径不满足安全网页链接条件，未生成 PR 链接。</span>
                    )}
                    <span className="ev-muted">
                      仅本地读取，不自动 fetch/push、不创建 PR；ahead/behind 相对本地跟踪引用。
                    </span>
                  </div>
                ) : project.remoteInspected ? (
                  <div className="ev-handoff-project-path">
                    <span className="ev-muted">仅本地仓库，未配置远端（不生成 PR 链接，不会自动推送）</span>
                  </div>
                ) : null}
                {project.steps.map((step) => (
                  <div key={`${project.projectId}-${step.stepId}`} className="ev-handoff-step">
                    <div className="ev-row ev-wrap">
                      <strong>{step.title || step.stepId}</strong>
                      <ToneBadge tone={acceptanceStateTone(step.acceptanceState)}>
                        验收 · {acceptanceStateLabel(step.acceptanceState)}
                      </ToneBadge>
                      {step.outcome ? (
                        <ToneBadge tone={attemptOutcomeTone(step.outcome)}>
                          {attemptOutcomeLabel(step.outcome)}
                        </ToneBadge>
                      ) : null}
                      <span className="ev-muted">
                        尝试{' '}
                        {step.attemptId
                          ? `#${step.attemptNo ?? '—'} · ${shortId(step.attemptId, 10)}`
                          : '未记录'}
                      </span>
                    </div>
                    <dl className="ev-handoff-kv">
                      <div>
                        <dt>尝试分支</dt>
                        <dd>
                          {step.attemptBranch ? (
                            <code>{step.attemptBranch}</code>
                          ) : (
                            <span className="ev-muted">未在尝试绑定中记录</span>
                          )}
                        </dd>
                      </div>
                      <div>
                        <dt>当前尝试提交</dt>
                        <dd>
                          {step.commit ? (
                            <>
                              <code title={step.commit}>{step.commit}</code>
                              <small className="ev-muted">
                                {step.commitSource === 'attempt' ? '尝试 head' : '交付/变更证据'}
                              </small>
                            </>
                          ) : (
                            <span className="ev-muted">未记录</span>
                          )}
                        </dd>
                      </div>
                      <div>
                        <dt>基线提交</dt>
                        <dd>
                          {step.baseCommit ? (
                            <code title={step.baseCommit}>{shortHash(step.baseCommit, 12)}</code>
                          ) : (
                            <span className="ev-muted">未记录</span>
                          )}
                        </dd>
                      </div>
                      <div>
                        <dt>worktree</dt>
                        <dd>
                          {step.worktree ? (
                            <code>{step.worktree}</code>
                          ) : (
                            <span className="ev-muted">未记录</span>
                          )}
                        </dd>
                      </div>
                    </dl>
                    <div className="ev-handoff-step-stats">
                      <span>
                        <FileText size={12} aria-hidden="true" />
                        {step.fileCount} 文件 · +{step.additions} −{step.deletions}
                      </span>
                      <span>
                        <FlaskConical size={12} aria-hidden="true" />
                        {step.tests.length
                          ? `${step.testPassed} 通过 / ${step.testFailed} 失败`
                          : '未记录测试结果'}
                      </span>
                    </div>
                    {step.files.length ? (
                      <ul className="ev-handoff-files">
                        {step.files.map((file) => (
                          <li key={`${step.stepId}-${file.path}`}>
                            <code className="ellipsis" title={file.path}>
                              {file.path}
                            </code>
                            <span className="ev-handoff-file-status">{file.status || 'modified'}</span>
                            <span className="counts">
                              <b>+{file.additions}</b>
                              <b>−{file.deletions}</b>
                            </span>
                          </li>
                        ))}
                      </ul>
                    ) : null}
                    {step.tests.length ? (
                      <ul className="ev-handoff-tests">
                        {step.tests.map((test, index) => (
                          <li key={`${step.stepId}-test-${index}`}>
                            <span>{test.summary || '测试'}</span>
                            <span className="counts">
                              <b>{test.passed} 通过</b>
                              <b>{test.failed} 失败</b>
                            </span>
                            <small className="ev-muted">共 {test.total}</small>
                          </li>
                        ))}
                      </ul>
                    ) : null}
                  </div>
                ))}
              </article>
            ))}
          </div>
        )}
      </div>

      {model.verification ? (
        <div className="ev-handoff-section">
          <div className="ev-handoff-section-head">
            <h4>验证结果摘要</h4>
            <ToneBadge tone={model.verification.failed ? 'warn' : 'ok'}>
              {model.verification.passed} 通过 · {model.verification.failed} 失败
            </ToneBadge>
          </div>
          {model.verification.checks.length ? (
            <details className="ev-details ev-handoff-checks">
              <summary>逐项检查（{model.verification.checks.length}）</summary>
              <ul className="ev-check-list">
                {model.verification.checks.map((check, index) => (
                  <li
                    key={`${check.name}-${index}`}
                    className={check.passed ? 'is-pass' : 'is-fail'}
                  >
                    {check.passed ? <CheckCircle2 size={14} /> : <XCircle size={14} />}
                    <span className="ev-check-name">{check.name}</span>
                    {check.detail ? <small className="ev-muted">{check.detail}</small> : null}
                  </li>
                ))}
              </ul>
            </details>
          ) : (
            <p className="ev-muted ev-inline-empty">验证汇总没有逐项检查明细。</p>
          )}
        </div>
      ) : (
        <p className="ev-muted ev-inline-empty">交付证据未附带验证结果汇总。</p>
      )}

      {model.gate.enabled && model.gate.blockers.length ? (
        <ul className="ev-blocker-list">
          {model.gate.blockers.map((blocker, index) => (
            <li key={`handoff-blocker-${index}`} className="ev-blocker">
              <AlertTriangle size={13} />
              <span>{blocker}</span>
            </li>
          ))}
        </ul>
      ) : null}

      {model.decisions.length ? (
        <div className="ev-handoff-decisions">
          <span className="ev-field-label">签收记录</span>
          <ul>
            {model.decisions.map((decision) => (
              <li key={decision.id}>
                <div className="ev-row ev-wrap">
                  <ToneBadge
                    tone={
                      decision.action === 'accepted'
                        ? 'ok'
                        : decision.action === 'rework'
                          ? 'warn'
                          : 'info'
                    }
                  >
                    {decisionActionLabel(decision.action)}
                  </ToneBadge>
                  <span>{decision.actor}</span>
                  <time className="ev-muted">{formatDateTime(decision.createdAt)}</time>
                </div>
                {decision.reason ? <p>{decision.reason}</p> : null}
              </li>
            ))}
          </ul>
        </div>
      ) : null}

      <div className="ev-handoff-issue">
        <label className="ev-field">
          <span>关联 Issue / PR 链接（可选，仅本机保存，仅支持 http/https）</span>
          <div className="ev-handoff-issue-row">
            <input
              type="text"
              value={issueDraft}
              onChange={(event) => {
                setIssueDraft(event.target.value)
                setIssueError(null)
                setIssueNotice(null)
              }}
              placeholder="https://example.com/issues/123"
              spellCheck={false}
              autoComplete="off"
              aria-label="关联 Issue 或 PR 链接"
              aria-invalid={Boolean(issueDraft.trim()) && !draftValidation.ok}
            />
            <button
              type="button"
              className="ev-btn ev-btn--sm"
              onClick={handleSaveIssue}
              title="校验并保存到当前浏览器 localStorage，不联网、不上传"
            >
              <Save size={13} />
              保存链接
            </button>
            {issueUrl || issueDraft ? (
              <button
                type="button"
                className="ev-btn ev-btn--sm ev-btn--ghost"
                onClick={handleClearIssue}
                title="清除本机保存的链接"
              >
                <X size={13} />
                清除
              </button>
            ) : null}
          </div>
        </label>
        {issueProblem ? (
          <p className="ev-handoff-error" role="alert">
            {issueProblem}
          </p>
        ) : null}
        {issueNotice ? (
          <p className="ev-handoff-notice" role="status">
            {issueNotice}
          </p>
        ) : null}
        {issueUrl ? (
          <div className="ev-handoff-issue-saved">
            <ToneBadge tone="ok" icon={<Link2 size={11} />}>
              已保存到本机
            </ToneBadge>
            <a
              className="ev-handoff-link"
              href={issueUrl}
              target="_blank"
              rel="noopener noreferrer"
              title="仅在你点击时于新标签打开，不会自动访问"
            >
              <ExternalLink size={12} aria-hidden="true" />
              打开链接
            </a>
            <button
              type="button"
              className="ev-btn ev-btn--sm ev-btn--ghost"
              onClick={() => void handleCopyIssue()}
            >
              <Copy size={12} />
              复制链接
            </button>
          </div>
        ) : (
          <p className="ev-muted ev-handoff-hint">
            尚未保存链接。链接只保存在当前浏览器 localStorage（按交付 ID 区分），不会上传、自动联网或自动打开；用于 Markdown 引用。
          </p>
        )}
      </div>

      <ForgePanel
        conversationId={conversationId}
        projects={model.projects}
        markdown={markdown}
        fallbackTitle={model.conversationTitle}
        issueInput={issueDraft.trim() || issueUrl || ''}
      />

      <details className="ev-details ev-handoff-preview">
        <summary>Markdown 交接包预览（{markdown.length} 字符）</summary>
        <pre>{markdown}</pre>
      </details>
    </SectionCard>
  )
}
