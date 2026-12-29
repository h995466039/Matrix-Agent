import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { createPortal } from 'react-dom'
import {
  AlertTriangle,
  CheckCircle2,
  Copy,
  ExternalLink,
  GitBranch,
  GitPullRequest,
  Link2,
  RefreshCw,
  SquareTerminal,
  X,
  XCircle,
} from 'lucide-react'
import { copyText } from '../../desktop'
import { newIdempotencyKey } from '../../features/studio/p2/p2Api'
import {
  FORGE_BODY_MAX,
  FORGE_TITLE_MAX,
  buildForgePrDraft,
  createForgePr,
  forgeCheckStateLabel,
  forgeCheckStateTone,
  forgeChecksStateLabel,
  forgeChecksStateTone,
  forgeErrorText,
  forgeIssueStateLabel,
  getForgeChecks,
  getForgeStatus,
  inspectForgeIssueLink,
  readForgeIssue,
  safeForgeRemoteName,
  validateForgeBranchInput,
  type ForgeChecks,
  type ForgeIssue,
  type ForgePrCreateResult,
  type ForgeProvider,
  type ForgeStatus,
} from '../forgeApi'
import type { HandoffProjectEntry } from './handoffModel'
import { InlineNotice, ProjectChip, ToneBadge } from './SharedBits'

export interface ForgePanelProps {
  conversationId: string | null
  projects: HandoffProjectEntry[]
  markdown: string
  fallbackTitle: string
  /** The issue link currently typed/saved in the handoff card (http/https only). */
  issueInput: string
}

function formatClock(value: string): string {
  const date = new Date(value)
  if (Number.isNaN(date.getTime())) return value
  return date.toLocaleTimeString('zh-CN', { hour12: false })
}

function hasControlCharacters(value: string): boolean {
  for (let index = 0; index < value.length; index += 1) {
    const code = value.charCodeAt(index)
    if (code < 0x20 || code === 0x7f) return true
  }
  return false
}

interface ForgePrDraft {
  title: string
  body: string
  base: string
  head: string
  draft: boolean
}

interface ForgePrDraftRecord {
  draft: ForgePrDraft
  auto: ForgePrDraft
  deliveryKey: string
}

interface ForgePrSubmission extends ForgePrDraft {
  projectId: string
  remoteName: string | null
}

const EMPTY_FORGE_PR_DRAFT: ForgePrDraft = {
  title: '',
  body: '',
  base: '',
  head: '',
  draft: false,
}

function sameForgePrDraft(left: ForgePrDraft, right: ForgePrDraft): boolean {
  return (
    left.title === right.title &&
    left.body === right.body &&
    left.base === right.base &&
    left.head === right.head &&
    left.draft === right.draft
  )
}

function forgeDeliveryKey(markdown: string, fallbackTitle: string): string {
  return `${fallbackTitle}\u0000${markdown}`
}

function autoForgePrDraft(
  project: HandoffProjectEntry,
  markdown: string,
  fallbackTitle: string,
): ForgePrDraft {
  const draft = buildForgePrDraft(markdown, fallbackTitle)
  return {
    title: draft.title,
    body: draft.body,
    base: project.remote?.compareBase || 'main',
    head: project.remote?.branch || project.projectBranch || '',
    draft: false,
  }
}

export default function ForgePanel({
  conversationId,
  projects,
  markdown,
  fallbackTitle,
  issueInput,
}: ForgePanelProps) {
  const selectable = useMemo(
    () => projects.filter((project) => Boolean(project.projectId)),
    [projects],
  )

  const [selectedId, setSelectedId] = useState('')
  useEffect(() => {
    if (selectable.length === 0) {
      if (selectedId) setSelectedId('')
      return
    }
    if (selectable.some((project) => project.projectId === selectedId)) return
    const preferred =
      selectable.find(
        (project) => project.remote?.provider === 'github' || project.remote?.provider === 'gitlab',
      ) ?? selectable[0]
    setSelectedId(preferred?.projectId ?? '')
  }, [selectable, selectedId])

  const selectedProject = useMemo(
    () => selectable.find((project) => project.projectId === selectedId) ?? null,
    [selectable, selectedId],
  )

  const [status, setStatus] = useState<ForgeStatus | null>(null)
  const [statusLoading, setStatusLoading] = useState(false)
  const [statusError, setStatusError] = useState<string | null>(null)
  const statusRequestRef = useRef(0)

  // Read-only checks state (declared before effects that reset it on project change).
  const [checks, setChecks] = useState<ForgeChecks | null>(null)
  const [checksLoading, setChecksLoading] = useState(false)
  const [checksError, setChecksError] = useState<string | null>(null)
  const checksRequestRef = useRef(0)

  const loadStatus = useCallback(async (projectId: string) => {
    const requestId = ++statusRequestRef.current
    setStatusLoading(true)
    setStatusError(null)
    try {
      const result = await getForgeStatus(projectId || undefined)
      if (requestId !== statusRequestRef.current) return
      setStatus(result)
    } catch (error) {
      if (requestId !== statusRequestRef.current) return
      setStatus(null)
      setStatusError(forgeErrorText(error))
    } finally {
      if (requestId === statusRequestRef.current) setStatusLoading(false)
    }
  }, [])

  useEffect(() => {
    void loadStatus(selectedId)
  }, [loadStatus, selectedId])

  const [issueResult, setIssueResult] = useState<ForgeIssue | null>(null)
  const [issueError, setIssueError] = useState<string | null>(null)
  const [issueLoading, setIssueLoading] = useState(false)
  const issueRequestRef = useRef(0)
  const issueCheck = useMemo(() => inspectForgeIssueLink(issueInput), [issueInput])

  useEffect(() => {
    issueRequestRef.current += 1
    setIssueResult(null)
    setIssueError(null)
    setIssueLoading(false)
  }, [issueCheck.url])

  const handleReadIssue = async () => {
    if (!issueCheck.ok || !issueCheck.url) return
    const requestId = ++issueRequestRef.current
    setIssueLoading(true)
    setIssueError(null)
    setIssueResult(null)
    try {
      const result = await readForgeIssue({
        url: issueCheck.url,
        ...(selectedId ? { projectId: selectedId } : {}),
      })
      if (requestId !== issueRequestRef.current) return
      setIssueResult(result)
    } catch (error) {
      if (requestId !== issueRequestRef.current) return
      setIssueError(forgeErrorText(error))
    } finally {
      if (requestId === issueRequestRef.current) setIssueLoading(false)
    }
  }

  const [copiedKey, setCopiedKey] = useState<string | null>(null)
  const [copyError, setCopyError] = useState<string | null>(null)
  const handleCopy = async (text: string, key: string) => {
    if (!text) return
    try {
      await copyText(text)
      setCopiedKey(key)
      setCopyError(null)
    } catch {
      setCopyError('复制失败：当前环境无法写入剪贴板，请手动选择内容复制。')
    }
  }

  // ----- PR / MR creation modal -------------------------------------------
  const [modalOpen, setModalOpen] = useState(false)
  const [prForm, setPrForm] = useState<ForgePrDraft>(EMPTY_FORGE_PR_DRAFT)
  const [prAuto, setPrAuto] = useState<ForgePrDraft>(EMPTY_FORGE_PR_DRAFT)
  const [prRestored, setPrRestored] = useState(false)
  const [prSubmission, setPrSubmission] = useState<ForgePrSubmission | null>(null)
  const [prKey, setPrKey] = useState(() => newIdempotencyKey('forge-pr'))
  const [prSubmitting, setPrSubmitting] = useState(false)
  const [prError, setPrError] = useState<string | null>(null)
  const [prResult, setPrResult] = useState<ForgePrCreateResult | null>(null)
  const [createdResult, setCreatedResult] = useState<ForgePrCreateResult | null>(null)
  const modalRef = useRef<HTMLDivElement | null>(null)
  const prDraftsRef = useRef<Record<string, ForgePrDraftRecord>>({})
  const prSubmittingRef = useRef(false)
  const prTitle = prForm.title
  const prBody = prForm.body
  const prBase = prForm.base
  const prHead = prForm.head
  const prDraft = prForm.draft

  useEffect(() => {
    setIssueResult(null)
    setIssueError(null)
    setCreatedResult(null)
    setChecks(null)
    setChecksError(null)
    setModalOpen(false)
    setPrError(null)
    setPrResult(null)
    setPrSubmission(null)
    setPrRestored(false)
  }, [selectedId])

  useEffect(() => {
    if (!modalOpen) return undefined
    const previous = document.activeElement instanceof HTMLElement ? document.activeElement : null
    const focusFrame = window.requestAnimationFrame(() => {
      const root = modalRef.current
      if (!root) return
      const initial =
        root.querySelector<HTMLElement>('[data-initial-focus]') ??
        root.querySelector<HTMLElement>(
          'input:not(:disabled), textarea:not(:disabled), button:not(:disabled)',
        ) ??
        root
      initial.focus({ preventScroll: true })
    })
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') {
        if (prSubmittingRef.current) return
        event.preventDefault()
        setModalOpen(false)
        setPrError(null)
        setPrRestored(false)
        setPrSubmission(null)
        return
      }
      if (event.key !== 'Tab') return
      const root = modalRef.current
      if (!root) return
      const focusable = Array.from(
        root.querySelectorAll<HTMLElement>(
          'button:not(:disabled), input:not(:disabled), textarea:not(:disabled), select:not(:disabled), a[href], [tabindex]:not([tabindex="-1"])',
        ),
      ).filter((node) => node.offsetParent !== null)
      if (focusable.length === 0) {
        event.preventDefault()
        root.focus()
        return
      }
      const first = focusable[0]
      const last = focusable[focusable.length - 1]
      const active = document.activeElement
      if (event.shiftKey && (active === first || !root.contains(active))) {
        event.preventDefault()
        last.focus()
      } else if (!event.shiftKey && (active === last || !root.contains(active))) {
        event.preventDefault()
        first.focus()
      }
    }
    document.addEventListener('keydown', onKeyDown)
    return () => {
      window.cancelAnimationFrame(focusFrame)
      document.removeEventListener('keydown', onKeyDown)
      if (previous?.isConnected) previous.focus({ preventScroll: true })
    }
  }, [modalOpen])

  const openPrModal = () => {
    if (!selectedProject) return
    const auto = autoForgePrDraft(selectedProject, markdown, fallbackTitle)
    const deliveryKey = forgeDeliveryKey(markdown, fallbackTitle)
    const stored = prDraftsRef.current[selectedProject.projectId]
    const sameDelivery = stored?.deliveryKey === deliveryKey
    const restored = Boolean(
      stored && sameDelivery && !sameForgePrDraft(stored.draft, stored.auto),
    )
    if (stored && !sameDelivery) delete prDraftsRef.current[selectedProject.projectId]
    setPrAuto(auto)
    setPrForm(restored ? stored.draft : auto)
    setPrRestored(restored)
    if (restored) {
      prDraftsRef.current[selectedProject.projectId] = {
        draft: stored.draft,
        auto,
        deliveryKey,
      }
    }
    setPrKey(newIdempotencyKey('forge-pr'))
    setPrError(null)
    setPrResult(null)
    setPrSubmission(null)
    setModalOpen(true)
  }

  const closePrModal = () => {
    if (prSubmitting) return
    setModalOpen(false)
    setPrError(null)
    setPrRestored(false)
    setPrSubmission(null)
  }

  const patchPrForm = (patch: Partial<ForgePrDraft>) => {
    const next = { ...prForm, ...patch }
    setPrForm(next)
    if (selectedProject) {
      prDraftsRef.current[selectedProject.projectId] = {
        draft: next,
        auto: prAuto,
        deliveryKey: forgeDeliveryKey(markdown, fallbackTitle),
      }
    }
    setPrKey(newIdempotencyKey('forge-pr'))
    setPrError(null)
  }

  const restoreAutomaticPrDraft = () => {
    if (!selectedProject) return
    delete prDraftsRef.current[selectedProject.projectId]
    setPrForm(prAuto)
    setPrRestored(false)
    setPrKey(newIdempotencyKey('forge-pr'))
    setPrError(null)
    window.requestAnimationFrame(() => {
      modalRef.current?.querySelector<HTMLElement>('[data-initial-focus]')?.focus({
        preventScroll: true,
      })
    })
  }

  const discardSavedPrDraft = () => {
    if (prSubmitting) return
    if (selectedProject) delete prDraftsRef.current[selectedProject.projectId]
    closePrModal()
  }

  const titleError = useMemo(() => {
    const value = prTitle.trim()
    if (!value) return '标题不能为空。'
    if (value.length > FORGE_TITLE_MAX) return `标题过长（最多 ${FORGE_TITLE_MAX} 个字符）。`
    if (hasControlCharacters(value)) return '标题不能包含换行或控制字符。'
    return null
  }, [prTitle])
  const bodyError = prBody.length > FORGE_BODY_MAX ? `正文过长（最多 ${FORGE_BODY_MAX} 个字符）。` : null
  const baseError = useMemo(() => validateForgeBranchInput(prBase), [prBase])
  const headError = useMemo(() => validateForgeBranchInput(prHead), [prHead])
  const sameBranchError =
    !baseError &&
    !headError &&
    prBase.trim().length > 0 &&
    prHead.trim().length > 0 &&
    prBase.trim() === prHead.trim()
      ? 'head 分支不能与 base 分支相同。'
      : null
  const formError = titleError ?? bodyError ?? baseError ?? headError ?? sameBranchError

  const provider: ForgeProvider | null =
    status?.provider === 'github' || status?.provider === 'gitlab' ? status.provider : null
  const cli = provider === 'github' ? 'gh' : provider === 'gitlab' ? 'glab' : null
  const cliInfo = cli ? status?.clis[cli] : null
  const cliBlocked = Boolean(status && (!provider || !cliInfo?.available))
  const canSubmit = Boolean(
    selectedProject && !prSubmitting && !formError && !cliBlocked,
  )

  const handleConfirmCreate = async () => {
    if (!selectedProject || !canSubmit || prSubmittingRef.current) return
    const remoteName = safeForgeRemoteName(selectedProject.remote?.name)
    const submission: ForgePrSubmission = {
      projectId: selectedProject.projectId,
      remoteName: remoteName || null,
      title: prForm.title.trim(),
      body: prForm.body,
      base: prForm.base.trim(),
      head: prForm.head.trim(),
      draft: prForm.draft,
    }
    prSubmittingRef.current = true
    setPrSubmission(submission)
    setPrSubmitting(true)
    setPrError(null)
    try {
      const result = await createForgePr(
        {
          projectId: submission.projectId,
          ...(conversationId ? { conversationId } : {}),
          title: submission.title,
          body: submission.body,
          ...(submission.base ? { base: submission.base } : {}),
          ...(submission.head ? { head: submission.head } : {}),
          draft: submission.draft,
          confirm: true,
          ...(submission.remoteName ? { remoteName: submission.remoteName } : {}),
        },
        prKey,
      )
      delete prDraftsRef.current[submission.projectId]
      setPrResult(result)
      setCreatedResult(result)
      setPrRestored(false)
      setChecks(null)
      setChecksError(null)
    } catch (error) {
      setPrError(forgeErrorText(error))
    } finally {
      prSubmittingRef.current = false
      setPrSubmitting(false)
    }
  }

  // ----- read-only checks --------------------------------------------------
  const handleRefreshChecks = async () => {
    const createdUrl = createdResult?.url ?? null
    const projectId = selectedProject?.projectId ?? ''
    if (!createdUrl && !projectId) return
    const requestId = ++checksRequestRef.current
    setChecksLoading(true)
    setChecksError(null)
    try {
      const result = await getForgeChecks(createdUrl ? { url: createdUrl } : { projectId })
      if (requestId !== checksRequestRef.current) return
      setChecks(result)
    } catch (error) {
      if (requestId !== checksRequestRef.current) return
      setChecks(null)
      setChecksError(forgeErrorText(error))
    } finally {
      if (requestId === checksRequestRef.current) setChecksLoading(false)
    }
  }

  const fallbackPrUrl = selectedProject?.remote?.newPrUrl ?? null
  const providerLabelForCli =
    provider === 'github' ? 'GitHub' : provider === 'gitlab' ? 'GitLab' : 'Forge'

  return (
    <section className="ev-handoff-section ev-forge-panel" aria-label="Forge 集成">
      <div className="ev-handoff-section-head">
        <h4>
          <SquareTerminal size={14} aria-hidden="true" />
          Forge 集成（GitHub / GitLab CLI）
        </h4>
        <div className="ev-row ev-wrap">
          {statusLoading ? <span className="ev-muted">检测 CLI 中…</span> : null}
          <button
            type="button"
            className="ev-btn ev-btn--sm ev-btn--ghost"
            onClick={() => void loadStatus(selectedId)}
            disabled={statusLoading}
            title="重新检测本机 gh / glab 安装与版本（不联网）"
          >
            <RefreshCw size={12} aria-hidden="true" />
            重新检测
          </button>
        </div>
      </div>

      <p className="ev-muted ev-forge-note">
        仅检测本机 <code>gh</code> / <code>glab</code> 的安装与版本，不联网探测登录状态，也不会伪造已登录；读取 Issue、创建 PR/MR、查询 Checks
        只在你显式点击后由 CLI 真实执行，失败时展示真实脱敏错误。
      </p>

      {selectable.length > 1 ? (
        <label className="ev-field ev-forge-project-pick">
          <span>项目</span>
          <select
            value={selectedId}
            onChange={(event) => setSelectedId(event.target.value)}
            aria-label="选择 Forge 集成项目"
          >
            {selectable.map((project) => (
              <option key={project.projectId} value={project.projectId}>
                {project.code} · {project.name}
              </option>
            ))}
          </select>
        </label>
      ) : null}

      {selectedProject ? (
        <div className="ev-row ev-wrap ev-forge-target">
          <ProjectChip code={selectedProject.code} tone="blue" />
          <strong>{selectedProject.name}</strong>
          {status?.remote?.host && status.remote.path ? (
            <span className="ev-handoff-chip">
              <Link2 size={11} aria-hidden="true" />
              <code>
                {status.remote.host}/{status.remote.path}
              </code>
            </span>
          ) : (
            <span className="ev-muted">未检测到可用的 GitHub / GitLab 远端</span>
          )}
        </div>
      ) : (
        <p className="ev-muted ev-inline-empty">
          交付证据未记录项目，无法读取项目远端或创建 PR/MR。
        </p>
      )}

      {statusError ? (
        <div className="ev-inline-error" role="alert">
          Forge 状态检测失败：{statusError}
        </div>
      ) : null}

      {status ? (
        <div className="ev-forge-status" aria-label="Forge CLI 检测状态">
          <div className="ev-forge-cli-row">
            <ToneBadge
              tone={status.clis.gh.available ? 'ok' : 'idle'}
              icon={
                status.clis.gh.available ? (
                  <CheckCircle2 size={11} aria-hidden="true" />
                ) : (
                  <XCircle size={11} aria-hidden="true" />
                )
              }
            >
              gh {status.clis.gh.available ? `可用 · ${status.clis.gh.version ?? '版本未知'}` : '不可用'}
            </ToneBadge>
            {!status.clis.gh.available && status.clis.gh.error ? (
              <span className="ev-muted">{status.clis.gh.error}</span>
            ) : null}
          </div>
          <div className="ev-forge-cli-row">
            <ToneBadge
              tone={status.clis.glab.available ? 'ok' : 'idle'}
              icon={
                status.clis.glab.available ? (
                  <CheckCircle2 size={11} aria-hidden="true" />
                ) : (
                  <XCircle size={11} aria-hidden="true" />
                )
              }
            >
              glab{' '}
              {status.clis.glab.available ? `可用 · ${status.clis.glab.version ?? '版本未知'}` : '不可用'}
            </ToneBadge>
            {!status.clis.glab.available && status.clis.glab.error ? (
              <span className="ev-muted">{status.clis.glab.error}</span>
            ) : null}
          </div>
          <div className="ev-row ev-wrap">
            <span className="ev-handoff-chip">
              可处理 Provider：
              {status.provider
                ? `${status.providerLabel}（${status.cli ?? '—'}）`
                : selectedProject
                  ? '未识别（非 GitHub / GitLab 远端或未配置 remote）'
                  : '未指定项目'}
            </span>
            <span className="ev-muted">
              登录状态未探测（authChecked=false）；不伪造已登录，真实调用时由 CLI 返回真实结果或错误。
            </span>
          </div>
        </div>
      ) : null}

      {/* Read issue ------------------------------------------------------- */}
      <div className="ev-forge-block">
        <div className="ev-forge-block-head">
          <h5>读取 Issue（只读）</h5>
          <button
            type="button"
            className="ev-btn ev-btn--sm"
            onClick={() => void handleReadIssue()}
            disabled={!issueCheck.ok || issueLoading}
            title={
              issueCheck.ok
                ? `通过 ${issueCheck.provider === 'github' ? 'gh issue view' : 'glab issue view'} 读取真实 Issue（只读，不落库原文）`
                : issueCheck.error ?? '请先填写合法的 GitHub / GitLab Issue 链接'
            }
          >
            <Link2 size={12} aria-hidden="true" />
            {issueLoading ? '读取中…' : '读取 Issue'}
          </button>
        </div>
        {issueInput.trim() ? (
          <div className="ev-forge-issue-link">
            <code title={issueInput}>{issueCheck.url ?? issueInput.trim()}</code>
            {!issueCheck.ok ? (
              <span className="ev-handoff-error" role="status">
                {issueCheck.error}
              </span>
            ) : (
              <span className="ev-muted">
                将由 {issueCheck.provider === 'github' ? 'gh issue view' : 'glab issue view'} 读取真实数据，不落库原文
              </span>
            )}
          </div>
        ) : (
          <p className="ev-muted ev-handoff-hint">
            在上方“关联 Issue / PR 链接”填写 GitHub / GitLab Issue 链接（仅 http/https）后，可在此读取真实标题、状态、标签与正文摘要。
          </p>
        )}
        {issueError ? (
          <div className="ev-inline-error" role="alert">
            {issueError}
          </div>
        ) : null}
        {issueResult ? (
          <div className="ev-forge-issue-result" aria-label="Issue 读取结果">
            <div className="ev-row ev-wrap">
              <ToneBadge
                tone={
                  issueResult.state === 'open' || issueResult.state === 'opened' ? 'ok' : 'idle'
                }
              >
                {forgeIssueStateLabel(issueResult.state)}
              </ToneBadge>
              <strong>{issueResult.title}</strong>
              {issueResult.labels.map((label) => (
                <span key={label} className="ev-handoff-chip">
                  {label}
                </span>
              ))}
            </div>
            <p className="ev-forge-issue-body">{issueResult.bodySummary || '（正文为空）'}</p>
            <div className="ev-row ev-wrap">
              <a
                className="ev-handoff-link"
                href={issueResult.url}
                target="_blank"
                rel="noopener noreferrer"
                title="仅在你点击时于新标签打开，不会自动访问"
              >
                <ExternalLink size={12} aria-hidden="true" />
                打开真实 Issue #{issueResult.number}
              </a>
              <span className="ev-muted">
                来源：{issueResult.provider === 'github' ? 'gh' : 'glab'} · {issueResult.repository}
                {issueResult.truncated ? ' · 正文摘要已截断' : ''}
              </span>
            </div>
          </div>
        ) : null}
      </div>

      {/* Create PR / MR --------------------------------------------------- */}
      <div className="ev-forge-block">
        <div className="ev-forge-block-head">
          <h5>创建 PR / MR（确认后真实调用 CLI）</h5>
          <button
            type="button"
            className="ev-btn ev-btn--sm"
            onClick={openPrModal}
            disabled={!selectedProject}
            title={selectedProject ? '打开 Studio 确认弹层（确认前不会调用创建 API）' : '没有可用项目'}
          >
            <GitPullRequest size={12} aria-hidden="true" />
            创建 PR / MR
          </button>
        </div>
        <p className="ev-muted ev-handoff-hint">
          不会自动 push；需要本地提交/分支已在远端或由你后续处理，CLI 将真实调用 gh/glab。确认前不会调用创建 API。
        </p>

        {selectedProject && status && !status.available ? (
          <InlineNotice tone="warn" icon={<AlertTriangle size={14} />}>
            <strong>CLI 不可用或远端不受支持，无法真实创建。</strong>
            <span>
              {' '}
              {provider ? `${cli ?? 'gh/glab'} 未安装或不在 PATH 中。` : '当前远端不是 GitHub / GitLab。'}
              可先复制新建 PR 链接或交接 Markdown 作为回退；安装/登录 CLI 后重新检测即可真实创建。
            </span>
            <div className="ev-form-actions ev-forge-fallback-actions">
              <button
                type="button"
                className="ev-btn ev-btn--sm"
                onClick={() => void handleCopy(fallbackPrUrl ?? '', 'fallback-pr')}
                disabled={!fallbackPrUrl}
                title={
                  fallbackPrUrl
                    ? '复制本地生成的新建 PR 页面链接（不联网、不创建）'
                    : '当前远端无法生成安全的新建 PR 链接'
                }
              >
                <Link2 size={12} aria-hidden="true" />
                {copiedKey === 'fallback-pr' ? '已复制 PR 链接' : '复制 PR 链接'}
              </button>
              <button
                type="button"
                className="ev-btn ev-btn--sm"
                onClick={() => void handleCopy(markdown, 'fallback-md')}
                disabled={!markdown.trim()}
              >
                <Copy size={12} aria-hidden="true" />
                {copiedKey === 'fallback-md' ? '已复制交接 Markdown' : '复制交接 Markdown'}
              </button>
            </div>
            {!fallbackPrUrl ? (
              <p className="ev-muted ev-forge-fallback-url">
                当前远端未生成安全的新建 PR 链接（仅支持 GitHub / GitLab 主机与仓库路径）。
              </p>
            ) : (
              <p className="ev-muted ev-forge-fallback-url">
                <code>{fallbackPrUrl}</code>
              </p>
            )}
          </InlineNotice>
        ) : null}
        {copyError ? (
          <div className="ev-inline-error" role="alert">
            {copyError}
          </div>
        ) : null}

        {createdResult ? (
          <div className="ev-forge-created" role="status">
            <div className="ev-row ev-wrap">
              <ToneBadge tone="ok" icon={<CheckCircle2 size={11} aria-hidden="true" />}>
                已创建 {createdResult.provider === 'github' ? 'PR' : 'MR'}
              </ToneBadge>
              <strong>{createdResult.title}</strong>
              <span className="ev-muted ev-row-inline">
                <GitBranch size={11} aria-hidden="true" />
                {createdResult.head} → {createdResult.base ?? '默认分支'}
                {createdResult.draft ? ' · Draft' : ''}
              </span>
            </div>
            {createdResult.url ? (
              <div className="ev-row ev-wrap ev-forge-created-url">
                <a
                  className="ev-handoff-link"
                  href={createdResult.url}
                  target="_blank"
                  rel="noopener noreferrer"
                  title="仅在你点击时于新标签打开"
                >
                  <ExternalLink size={12} aria-hidden="true" />
                  {createdResult.url}
                </a>
                <button
                  type="button"
                  className="ev-btn ev-btn--sm ev-btn--ghost"
                  onClick={() => void handleCopy(createdResult.url ?? '', 'created')}
                >
                  <Copy size={12} aria-hidden="true" />
                  {copiedKey === 'created' ? '已复制' : '复制 URL'}
                </button>
              </div>
            ) : (
              <p className="ev-handoff-error" role="status">
                {createdResult.warning ?? 'CLI 未在输出中返回 PR/MR 链接，请到远端确认。'}
              </p>
            )}
          </div>
        ) : null}
      </div>

      {/* Read-only checks ------------------------------------------------- */}
      <div className="ev-forge-block">
        <div className="ev-forge-block-head">
          <h5>Checks 状态（只读）</h5>
          <button
            type="button"
            className="ev-btn ev-btn--sm"
            onClick={() => void handleRefreshChecks()}
            disabled={checksLoading || (!selectedProject && !createdResult?.url)}
            title="只读查询当前 PR/MR checks（gh pr checks / glab ci status），不修改任何状态"
          >
            <RefreshCw size={12} aria-hidden="true" />
            {checksLoading ? '查询中…' : '刷新 Checks'}
          </button>
        </div>
        {checksError ? (
          <div className="ev-inline-error" role="alert">
            Checks 查询失败：{checksError}
          </div>
        ) : null}
        {checks ? (
          <div className="ev-forge-checks" aria-label="Checks 查询结果">
            <div className="ev-row ev-wrap">
              <ToneBadge tone={forgeChecksStateTone(checks.state)}>
                {forgeChecksStateLabel(checks.state)}
              </ToneBadge>
              <span className="ev-muted">
                {checks.available
                  ? `共 ${checks.summary.total} · 通过 ${checks.summary.passed} · 失败 ${checks.summary.failed} · 等待 ${checks.summary.pending} · 跳过 ${checks.summary.skipped}`
                  : '未取得真实 Checks 数据'}
              </span>
              {checks.target.branch ? (
                <span className="ev-handoff-chip">
                  <GitBranch size={11} aria-hidden="true" />
                  <code>{checks.target.branch}</code>
                </span>
              ) : null}
            </div>
            {!checks.available && checks.error ? (
              <div className="ev-inline-error" role="alert">
                {checks.error}
              </div>
            ) : null}
            {checks.available ? (
              checks.checks.length > 0 ? (
                <ul className="ev-forge-check-list">
                  {checks.checks.map((check, index) => (
                    <li key={`${check.name}-${index}`}>
                      <ToneBadge tone={forgeCheckStateTone(check.state)}>
                        {forgeCheckStateLabel(check.state)}
                      </ToneBadge>
                      <span className="ev-forge-check-name">{check.name}</span>
                      {check.description ? (
                        <small className="ev-muted">{check.description}</small>
                      ) : null}
                      {check.link ? (
                        <a
                          className="ev-handoff-link"
                          href={check.link}
                          target="_blank"
                          rel="noopener noreferrer"
                          title="仅在你点击时于新标签打开"
                        >
                          <ExternalLink size={11} aria-hidden="true" />
                          详情
                        </a>
                      ) : null}
                    </li>
                  ))}
                </ul>
              ) : (
                <p className="ev-muted ev-inline-empty">当前 PR/MR 没有配置 Checks。</p>
              )
            ) : null}
            <span className="ev-muted ev-forge-timestamp">
              查询时间：{formatClock(checks.checkedAt)} · CLI：{checks.cli ?? '—'}
            </span>
          </div>
        ) : !checksLoading && !checksError ? (
          <p className="ev-muted ev-handoff-hint">
            点击“刷新 Checks”只读查询当前 PR/MR 的 checks 状态；没有任何结果时会明确返回错误而不是伪造成功。
          </p>
        ) : null}
      </div>

      {modalOpen
        ? createPortal(
            <div
              className="ev-root ev-forge-modal-layer"
              role="presentation"
              onMouseDown={(event) => {
                if (event.target === event.currentTarget && !prSubmitting) closePrModal()
              }}
            >
              <div
                ref={modalRef}
                className="ev-forge-modal"
                role="dialog"
                aria-modal="true"
                aria-labelledby="ev-forge-modal-title"
                aria-busy={prSubmitting}
                data-testid="forge-pr-modal"
                tabIndex={-1}
              >
                <header className="ev-forge-modal-head">
                  <div className="ev-row">
                    <GitPullRequest size={15} aria-hidden="true" />
                    <h3 id="ev-forge-modal-title">
                      创建 {provider === 'gitlab' ? 'Merge Request' : 'Pull Request'} ·{' '}
                      {providerLabelForCli}
                    </h3>
                  </div>
                  <button
                    type="button"
                    className="ev-btn ev-btn--sm ev-btn--ghost"
                    onClick={closePrModal}
                    disabled={prSubmitting}
                    aria-label="关闭创建确认弹层"
                    title="关闭 (Esc)"
                  >
                    <X size={14} aria-hidden="true" />
                  </button>
                </header>
                <div className="ev-forge-modal-body">
                  {prResult ? (
                    <div className="ev-forge-success" role="status">
                      <div className="ev-row">
                        <CheckCircle2 size={16} className="ev-ic-ok" aria-hidden="true" />
                        <strong>
                          已创建 {prResult.provider === 'gitlab' ? 'MR' : 'PR'} · {prResult.title}
                        </strong>
                      </div>
                      {prSubmission ? (
                        <details className="ev-forge-submitted">
                          <summary>
                            查看已发送正文 · {prSubmission.body.length.toLocaleString('zh-CN')} 字符
                          </summary>
                          <pre>{prSubmission.body || '（空正文）'}</pre>
                        </details>
                      ) : null}
                      {prResult.url ? (
                        <>
                          <p className="ev-muted">真实 PR/MR 链接（来自 CLI 输出）：</p>
                          <a
                            className="ev-handoff-link ev-forge-result-link"
                            href={prResult.url}
                            target="_blank"
                            rel="noopener noreferrer"
                            title="仅在你点击时于新标签打开"
                          >
                            <ExternalLink size={13} aria-hidden="true" />
                            {prResult.url}
                          </a>
                          <dl className="ev-handoff-kv ev-forge-result-kv">
                            {prSubmission ? (
                              <div>
                                <dt>项目</dt>
                                <dd>
                                  <code>{prSubmission.projectId}</code>
                                </dd>
                              </div>
                            ) : null}
                            <div>
                              <dt>分支</dt>
                              <dd>
                                <code>{prResult.head}</code> → <code>{prResult.base ?? '默认分支'}</code>
                              </dd>
                            </div>
                            <div>
                              <dt>草稿 / 远端</dt>
                              <dd>
                                {prResult.draft ? 'Draft' : '正式'} · <code>{prResult.remoteName}</code>
                              </dd>
                            </div>
                          </dl>
                          <div className="ev-form-actions">
                            <button
                              type="button"
                              className="ev-btn ev-btn--sm ev-btn--primary"
                              onClick={() => void handleCopy(prResult.url ?? '', 'modal')}
                            >
                              <Copy size={12} aria-hidden="true" />
                              {copiedKey === 'modal' ? '已复制' : '复制 URL'}
                            </button>
                            <button type="button" className="ev-btn ev-btn--sm" onClick={closePrModal}>
                              关闭
                            </button>
                          </div>
                        </>
                      ) : (
                        <>
                          <p className="ev-handoff-error" role="status">
                            {prResult.warning ?? 'CLI 未在输出中返回 PR/MR 链接，请到远端确认。'}
                          </p>
                          {prResult.outputSnippet ? (
                            <pre className="ev-forge-output">{prResult.outputSnippet}</pre>
                          ) : null}
                          <div className="ev-form-actions">
                            <button type="button" className="ev-btn ev-btn--sm" onClick={closePrModal}>
                              关闭
                            </button>
                          </div>
                        </>
                      )}
                      {copyError ? (
                        <div className="ev-inline-error" role="alert">
                          {copyError}
                        </div>
                      ) : null}
                    </div>
                  ) : (
                    <>
                      <InlineNotice tone="warn" icon={<AlertTriangle size={15} />}>
                        <strong>确认前不会调用创建 API。</strong>
                        <span>
                          {' '}
                          不会自动 push；需要本地提交/分支已在远端或由你后续处理，CLI 将真实调用 gh/glab。创建时不会加
                          --fill、不会 force：gh 显式传 --head 以避免推送/分叉提示，glab 显式传 --push=false。
                        </span>
                      </InlineNotice>

                      {cliBlocked ? (
                        <div className="ev-forge-fallback" role="status">
                          <strong>当前 CLI 不可用，无法真实创建。</strong>
                          <span className="ev-muted">
                            {provider
                              ? `${cli ?? 'gh/glab'} 未安装或不在 PATH 中。`
                              : '当前项目未检测到 GitHub / GitLab 远端。'}
                            可复制新建 PR 链接或交接 Markdown 作为回退；安装/登录 CLI 后重新检测即可真实创建。
                          </span>
                          <div className="ev-form-actions ev-forge-fallback-actions">
                            <button
                              type="button"
                              className="ev-btn ev-btn--sm"
                              onClick={() => void handleCopy(fallbackPrUrl ?? '', 'modal-pr')}
                              disabled={!fallbackPrUrl}
                              title={
                                fallbackPrUrl
                                  ? '复制本地生成的新建 PR 页面链接（不联网、不创建）'
                                  : '当前远端无法生成安全的新建 PR 链接'
                              }
                            >
                              <Link2 size={12} aria-hidden="true" />
                              {copiedKey === 'modal-pr' ? '已复制 PR 链接' : '复制 PR 链接'}
                            </button>
                            <button
                              type="button"
                              className="ev-btn ev-btn--sm"
                              onClick={() => void handleCopy(markdown, 'modal-md')}
                              disabled={!markdown.trim()}
                            >
                              <Copy size={12} aria-hidden="true" />
                              {copiedKey === 'modal-md' ? '已复制交接 Markdown' : '复制交接 Markdown'}
                            </button>
                          </div>
                          {fallbackPrUrl ? (
                            <p className="ev-muted ev-forge-fallback-url">
                              <code>{fallbackPrUrl}</code>
                            </p>
                          ) : (
                            <p className="ev-muted ev-forge-fallback-url">
                              当前远端未生成安全的新建 PR 链接（仅支持 GitHub / GitLab 主机与仓库路径）。
                            </p>
                          )}
                          <div className="ev-form-actions">
                            <button type="button" className="ev-btn ev-btn--sm" onClick={closePrModal}>
                              关闭
                            </button>
                          </div>
                        </div>
                      ) : (
                        <>
                          <div className="ev-forge-modal-target">
                            <span className="ev-handoff-chip">
                              项目 <code>{selectedProject?.code}</code>
                            </span>
                            <span className="ev-handoff-chip">
                              将被调用：<code>{cli ?? 'gh/glab'}</code>
                              {provider ? ` · ${providerLabelForCli}` : ''}
                            </span>
                            {status?.remote?.host && status.remote.path ? (
                              <span className="ev-handoff-chip">
                                <Link2 size={11} aria-hidden="true" />
                                <code>
                                  {status.remote.host}/{status.remote.path}
                                </code>
                              </span>
                            ) : null}
                            {statusLoading ? (
                              <span className="ev-muted">正在检测 CLI 状态…</span>
                            ) : null}
                            {statusError ? (
                              <span className="ev-muted">状态检测失败：{statusError}</span>
                            ) : null}
                          </div>

                          {prRestored && !prSubmitting ? (
                            <div className="ev-forge-draft-notice" role="status">
                              <span>
                                已恢复上次未提交的 PR / MR 草稿。关闭弹层不会丢弃这些修改。
                              </span>
                              <div className="ev-row ev-wrap">
                                <button
                                  type="button"
                                  className="ev-btn ev-btn--sm"
                                  onClick={restoreAutomaticPrDraft}
                                >
                                  还原自动生成内容
                                </button>
                                <button
                                  type="button"
                                  className="ev-btn ev-btn--sm"
                                  onClick={discardSavedPrDraft}
                                >
                                  舍弃草稿并关闭
                                </button>
                              </div>
                            </div>
                          ) : null}

                          {prSubmitting ? (
                            <InlineNotice tone="info" icon={<RefreshCw size={15} />}>
                              已冻结本次提交内容，正在等待 CLI 返回。等待期间仍可选择并复制正文。
                            </InlineNotice>
                          ) : null}

                          <label className="ev-field">
                            <span>
                              标题（必填，最多 {FORGE_TITLE_MAX} 字符）
                            </span>
                            <input
                              type="text"
                              value={prTitle}
                              onChange={(event) => {
                                patchPrForm({ title: event.target.value })
                              }}
                              placeholder="PR / MR 标题"
                              spellCheck={false}
                              autoComplete="off"
                              aria-label="PR 或 MR 标题"
                              aria-invalid={Boolean(titleError)}
                              aria-readonly={prSubmitting}
                              readOnly={prSubmitting}
                              data-initial-focus
                              autoFocus
                            />
                            {titleError ? <small className="ev-handoff-error">{titleError}</small> : null}
                          </label>

                          <label className="ev-field">
                            <span>
                              正文（由交接 Markdown 预填，可编辑，最多 {FORGE_BODY_MAX} 字符 · 当前{' '}
                              {prBody.length}）
                            </span>
                            <textarea
                              value={prBody}
                              onChange={(event) => {
                                patchPrForm({ body: event.target.value })
                              }}
                              rows={9}
                              placeholder="PR / MR 正文"
                              aria-label="PR 或 MR 正文"
                              aria-invalid={Boolean(bodyError)}
                              aria-readonly={prSubmitting}
                              readOnly={prSubmitting}
                              spellCheck={false}
                            />
                            {bodyError ? <small className="ev-handoff-error">{bodyError}</small> : null}
                          </label>

                          <div className="ev-forge-branch-grid">
                            <label className="ev-field">
                              <span>基分支 base（留空使用远端默认分支）</span>
                              <input
                                type="text"
                                value={prBase}
                                onChange={(event) => {
                                  patchPrForm({ base: event.target.value })
                                }}
                                placeholder="main"
                                spellCheck={false}
                                autoComplete="off"
                                aria-label="基分支 base"
                                aria-invalid={Boolean(baseError)}
                                readOnly={prSubmitting}
                              />
                              {baseError ? <small className="ev-handoff-error">{baseError}</small> : null}
                            </label>
                            <label className="ev-field">
                              <span>头分支 head（留空使用当前本地分支）</span>
                              <input
                                type="text"
                                value={prHead}
                                onChange={(event) => {
                                  patchPrForm({ head: event.target.value })
                                }}
                                placeholder="当前本地分支"
                                spellCheck={false}
                                autoComplete="off"
                                aria-label="头分支 head"
                                aria-invalid={Boolean(headError || sameBranchError)}
                                readOnly={prSubmitting}
                              />
                              {headError ? (
                                <small className="ev-handoff-error">{headError}</small>
                              ) : null}
                            </label>
                          </div>
                          {sameBranchError ? (
                            <p className="ev-handoff-error" role="alert">
                              {sameBranchError}
                            </p>
                          ) : null}

                          <label className="ev-forge-check">
                            <input
                              type="checkbox"
                              checked={prDraft}
                              onChange={(event) => {
                                patchPrForm({ draft: event.target.checked })
                              }}
                              disabled={prSubmitting}
                              aria-label="创建为草稿 Draft"
                            />
                            <span>创建为 Draft（草稿）</span>
                          </label>

                          {formError ? (
                            <div className="ev-inline-error" role="alert">
                              {formError}
                            </div>
                          ) : null}
                          {prError ? (
                            <div className="ev-inline-error" role="alert">
                              {prError}
                            </div>
                          ) : null}
                          {copyError ? (
                            <div className="ev-inline-error" role="alert">
                              {copyError}
                            </div>
                          ) : null}

                          <div className="ev-form-actions ev-forge-modal-actions">
                            <button
                              type="button"
                              className="ev-btn ev-btn--sm"
                              onClick={closePrModal}
                              disabled={prSubmitting}
                            >
                              取消
                            </button>
                            <button
                              type="button"
                              className="ev-btn ev-btn--sm ev-btn--primary"
                              onClick={() => void handleConfirmCreate()}
                              disabled={!canSubmit}
                              title={
                                cliBlocked
                                  ? 'CLI 不可用'
                                  : formError ?? '确认后将真实调用 gh/glab 创建 PR/MR'
                              }
                              data-testid="forge-pr-confirm"
                            >
                              {prSubmitting
                                ? 'CLI 创建中…'
                                : `确认并创建 ${provider === 'gitlab' ? 'MR' : 'PR'}`}
                            </button>
                          </div>
                          <p className="ev-muted ev-forge-modal-foot">
                            点击“确认并创建”前不会调用创建 API；确认后才会携带 Idempotency-Key
                            调用后端并真实执行 CLI。不会保存任何 token。
                          </p>
                        </>
                      )}
                    </>
                  )}
                </div>
              </div>
            </div>,
            document.body,
          )
        : null}
    </section>
  )
}
