import { useMemo, type ReactNode } from 'react'
import { useStudio } from '../store'
import { isRecord } from './permissionModel'

function readFilePreview(name: string, preview: string) {
  if (!['create_entry', 'write_file', 'delete_entry'].includes(name)) return null
  let args: unknown
  try {
    args = JSON.parse(preview)
  } catch {
    // Long previews can be truncated by the server. Show those verbatim.
    return null
  }
  if (!isRecord(args) || typeof args.path !== 'string' || !args.path) return null
  const creating = name === 'create_entry'
  const verb = creating
    ? args.kind === 'directory' ? '创建目录' : '创建文件'
    : name === 'write_file' ? '覆盖文件' : '删除条目'
  return {
    verb,
    path: args.path,
    projectId: typeof args.projectId === 'string' ? args.projectId : null,
    content: typeof args.content === 'string' ? args.content : null,
  }
}

export default function ApprovalPreview({
  name,
  preview,
  conversationId,
  checkoutLabel,
  summary,
  children,
}: {
  name: string
  preview: string
  conversationId: string
  checkoutLabel?: string
  summary: ReactNode
  children?: ReactNode
}) {
  const file = useMemo(() => readFilePreview(name, preview), [name, preview])
  const projectLabel = useStudio((state) => {
    if (!file) return null
    if (checkoutLabel) return checkoutLabel
    const members = state.projections[conversationId]?.members
    const id = file.projectId || (members?.length === 1 ? members[0]?.projectId : null)
    if (!id) return null
    const project = state.projects.find((entry) => entry.id === id)
    return project?.code || project?.name || id
  })
  if (!file) return <>{summary}{children}</>
  return (
    <div className="approval-file-preview">
      <div>
        {projectLabel ? <>在 <bdi>{projectLabel}</bdi> </> : null}
        {file.verb} <bdi>{file.path}</bdi>
      </div>
      {file.content !== null ? (
        <pre tabIndex={0} aria-label="待写入内容">{file.content || '（空文件）'}</pre>
      ) : null}
      {children ? (
        <details className="conv-toolcall-details">
          <summary>查看原始参数</summary>
          {children}
        </details>
      ) : null}
    </div>
  )
}
