import { useMemo, useState, type ReactNode } from 'react'
import {
  CircleAlert,
  CircleCheck,
  FolderGit2,
  Info,
  LoaderCircle,
  TriangleAlert,
} from 'lucide-react'
import type { ConversationProjection, StudioFeatures } from '../../types'
import { P2ApiError, p2ErrorText } from '../../features/studio/p2/p2Api'
import { useActiveProjection, useStudio, useStudioActions } from '../store'
import './tools.css'

export interface ToolProject {
  id: string
  code: string
  name: string
}

export type NoticeTone = 'info' | 'ok' | 'warn' | 'error'
export type PillTone = 'neutral' | 'ok' | 'warn' | 'danger' | 'accent' | 'blue' | 'lilac'

/** Projection of the panel's conversation: prefers the active projection, falls back to the store entry. */
export function useConversationProjection(conversationId: string): ConversationProjection | null {
  const active = useActiveProjection()
  const stored = useStudio((state) => state.projections[conversationId] ?? null)
  return active && active.conversation.id === conversationId ? active : stored
}

/** Conversation project members only; never fall back to unrelated catalog projects. */
export function useToolProjects(projection: ConversationProjection | null): ToolProject[] {
  const storeProjects = useStudio((state) => state.projects)
  return useMemo(() => {
    if (!projection) return []
    const members = projection.members ?? []
    if (members.length > 0) {
      const seen = new Set<string>()
      const list: ToolProject[] = []
      for (const member of members) {
        if (!member.projectId || seen.has(member.projectId)) continue
        seen.add(member.projectId)
        list.push({
          id: member.projectId,
          code: member.projectCode || member.projectId,
          name: member.projectName || '',
        })
      }
      if (list.length > 0) return list
    }
    const primaryId = projection.conversation.primaryProjectId ?? null
    if (primaryId) {
      const primary = storeProjects.find((project) => project.id === primaryId)
      if (primary) return [{ id: primary.id, code: primary.code, name: primary.name }]
    }
    return []
  }, [projection, storeProjects])
}

/** Selected project that automatically falls back to the first available project. */
export function useProjectSelection(projects: ToolProject[]): [string, (projectId: string) => void] {
  const [selected, setSelected] = useState('')
  const projectId = projects.some((project) => project.id === selected)
    ? selected
    : projects[0]?.id ?? ''
  return [projectId, setSelected]
}

/** Respects explicit server capability flags; unknown flags stay enabled. */
export function useFeatureFlag(feature: keyof StudioFeatures): boolean {
  const capabilities = useStudio((state) => state.capabilities)
  return capabilities?.features?.[feature] !== false
}

export function projectLabel(projects: ToolProject[], projectId: string): string {
  return projects.find((project) => project.id === projectId)?.code ?? projectId
}

/** Full human-readable error including HTTP status, machine code and details (for inline notices). */
export function toolError(error: unknown): string {
  return p2ErrorText(error, 'zh')
}

/** Short error message (for toast details). */
export function toolErrorBrief(error: unknown): string {
  if (error instanceof P2ApiError) return error.message || error.code
  if (error instanceof Error) return error.message || error.name
  if (typeof error === 'string') return error
  return '请求失败。'
}

export function isConflict(error: unknown): boolean {
  return error instanceof P2ApiError && error.status === 409
}

export function useToolToast() {
  const { showToast } = useStudioActions()
  return useMemo(
    () => ({
      success: (title: string, detail?: string) => showToast(title, detail, 'ok'),
      info: (title: string, detail?: string) => showToast(title, detail, 'info'),
      warn: (title: string, detail?: string) => showToast(title, detail, 'warn'),
      error: (title: string, error?: unknown) =>
        showToast(
          title,
          error === undefined ? undefined : typeof error === 'string' ? error : toolErrorBrief(error),
          'error',
        ),
    }),
    [showToast],
  )
}

export function NoConversation({ detail = '打开一个会话后即可使用此工具。' }: { detail?: string }) {
  return (
    <div className="mt mt-hint">
      <div className="mt-empty" role="status">
        <span className="mt-empty__icon">
          <Info size={20} aria-hidden="true" />
        </span>
        <strong>当前没有打开的会话</strong>
        <span>{detail}</span>
      </div>
    </div>
  )
}

export function Notice({
  tone = 'info',
  children,
  action,
}: {
  tone?: NoticeTone
  children: ReactNode
  action?: ReactNode
}) {
  const Icon =
    tone === 'error' ? CircleAlert : tone === 'warn' ? TriangleAlert : tone === 'ok' ? CircleCheck : Info
  return (
    <div className={`mt-note is-${tone}`} role={tone === 'error' ? 'alert' : 'status'}>
      <Icon size={15} aria-hidden="true" />
      <div className="mt-note__body">{children}</div>
      {action ? <div className="mt-note__action">{action}</div> : null}
    </div>
  )
}

export function Pill({ tone = 'neutral', children }: { tone?: PillTone; children: ReactNode }) {
  return <span className={`mt-pill is-${tone}`}>{children}</span>
}

export function Loading({ label }: { label: string }) {
  return (
    <div className="mt-loading" role="status">
      <LoaderCircle size={16} className="mt-spin" aria-hidden="true" />
      <span>{label}</span>
    </div>
  )
}

export function ProjectSelect({
  projects,
  value,
  onChange,
  disabled,
  label = '项目',
}: {
  projects: ToolProject[]
  value: string
  onChange: (projectId: string) => void
  disabled?: boolean
  label?: string
}) {
  return (
    <label className="mt-pick" title={label}>
      <FolderGit2 size={14} aria-hidden="true" />
      <span className="mt-sr-only">{label}</span>
      <select
        className="mt-select"
        aria-label={label}
        value={value}
        onChange={(event) => onChange(event.target.value)}
        disabled={disabled || projects.length === 0}
      >
        {projects.length === 0 ? <option value="">没有可用项目</option> : null}
        {projects.map((project) => (
          <option key={project.id} value={project.id}>
            {project.code}
            {project.name ? ` · ${project.name}` : ''}
          </option>
        ))}
      </select>
    </label>
  )
}
