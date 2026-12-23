import { useCallback, useState } from 'react'
import type { P1Projection } from './p1Api'
import type { P1Locale } from './p1Ui'
import { WorkflowPlansSection } from './WorkflowPlansSection'
import { WorkflowRunInspector } from './WorkflowRunInspector'
import { ManualWorkflowsSection } from './ManualWorkflowsSection'
import { AutomationsSection } from './AutomationsSection'

interface WorkflowsTabProps {
  locale: P1Locale
  conversationId: string
  projection: P1Projection | null
}

export function WorkflowsTab({ locale, conversationId, projection }: WorkflowsTabProps) {
  const [runIdInput, setRunIdInput] = useState('')
  const [inspectRequest, setInspectRequest] = useState<{ runId: string; nonce: number } | null>(null)

  const inspect = useCallback((runId: string) => {
    const id = runId.trim()
    if (!id) return
    setRunIdInput(id)
    setInspectRequest({ runId: id, nonce: Date.now() })
  }, [])

  return (
    <div className="studio-p1-stack">
      <WorkflowPlansSection
        locale={locale}
        conversationId={conversationId}
        projection={projection}
        onRunCreated={inspect}
      />
      <WorkflowRunInspector
        locale={locale}
        runIdInput={runIdInput}
        onRunIdInputChange={setRunIdInput}
        inspectRequest={inspectRequest}
        onInspect={inspect}
      />
      <ManualWorkflowsSection
        locale={locale}
        conversationId={conversationId}
        projection={projection}
        onOpenRun={inspect}
      />
      <AutomationsSection locale={locale} projection={projection} />
    </div>
  )
}
