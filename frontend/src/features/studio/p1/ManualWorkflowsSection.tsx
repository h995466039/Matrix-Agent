import { useCallback, useEffect, useState } from 'react'
import {
  createStudioWorkflow,
  createStudioWorkflowRun,
  listStudioWorkflows,
  p1ErrorMessage,
  type P1CreateWorkflowBody,
  type P1Projection,
  type P1ProjectionMember,
  type P1TargetKey,
  type P1WorkflowDefinition,
  type P1WorkflowStepDef,
} from './p1Api'
import {
  ErrorNotice,
  Field,
  LoadingLine,
  OkNotice,
  Section,
  StateBadge,
  t,
  useWriteKey,
  type P1Locale,
} from './p1Ui'

const EMPTY_MEMBERS: P1ProjectionMember[] = []

const OWNER_OPTIONS: Array<{ value: string; key: P1TargetKey }> = [
  { value: 'team:matrix:1', key: { kind: 'team', id: 'matrix', version: 1 } },
  { value: 'agent:ag-qh:1', key: { kind: 'agent', id: 'ag-qh', version: 1 } },
]

function defaultStepsJson(projectId: string): string {
  const steps: P1WorkflowStepDef[] = [
    {
      id: 'INV',
      title: '调查问题范围',
      owner: { kind: 'agent', id: 'ag-qh', version: 1 },
      projectId,
      output: '调查结论与关键证据',
      dependsOn: [],
      gate: false,
    },
    {
      id: 'SUM',
      title: '汇总并给出建议',
      owner: { kind: 'agent', id: 'ag-qh', version: 1 },
      projectId,
      output: '最终汇总与建议',
      dependsOn: ['INV'],
      gate: false,
    },
  ]
  return JSON.stringify(steps, null, 2)
}

function formatTargetKey(target: P1TargetKey | null | undefined): string {
  if (!target) return '—'
  return `${target.kind}:${target.id}@${target.version}`
}

interface ManualWorkflowsSectionProps {
  locale: P1Locale
  conversationId: string
  projection: P1Projection | null
  onOpenRun: (runId: string) => void
}

export function ManualWorkflowsSection({
  locale,
  conversationId,
  projection,
  onOpenRun,
}: ManualWorkflowsSectionProps) {
  const members = projection?.members ?? EMPTY_MEMBERS
  const firstProjectId = members[0]?.projectId ?? 'PRJ-EXAMPLE'

  const [name, setName] = useState('')
  const [ownerValue, setOwnerValue] = useState(OWNER_OPTIONS[0].value)
  const [stepsState, setStepsState] = useState(() => ({
    text: defaultStepsJson(firstProjectId),
    dirty: false,
  }))
  const [createBusy, setCreateBusy] = useState(false)
  const [createError, setCreateError] = useState('')
  const [createOk, setCreateOk] = useState('')
  const createKey = useWriteKey()

  const [workflows, setWorkflows] = useState<P1WorkflowDefinition[]>([])
  const [listLoading, setListLoading] = useState(true)
  const [listError, setListError] = useState('')
  const [runBusyId, setRunBusyId] = useState('')
  const [runError, setRunError] = useState('')
  const [runOk, setRunOk] = useState('')
  const runKey = useWriteKey()

  useEffect(() => {
    setStepsState(prev => (prev.dirty ? prev : { text: defaultStepsJson(firstProjectId), dirty: false }))
  }, [firstProjectId])

  const loadWorkflows = useCallback(async () => {
    setListLoading(true)
    setListError('')
    try {
      const data = await listStudioWorkflows()
      setWorkflows(Array.isArray(data.items) ? data.items : [])
    } catch (caught) {
      setListError(p1ErrorMessage(caught, locale))
    } finally {
      setListLoading(false)
    }
  }, [locale])

  useEffect(() => {
    void loadWorkflows()
  }, [loadWorkflows])

  async function submitCreate() {
    const nameValue = name.trim()
    if (!nameValue) {
      setCreateError(t(locale, '请填写名称 name。', 'name is required.'))
      return
    }
    let parsed: unknown
    try {
      parsed = JSON.parse(stepsState.text) as unknown
    } catch (caught) {
      const detail = caught instanceof Error ? caught.message : String(caught)
      setCreateError(t(locale, `步骤 JSON 解析失败：${detail}`, `Invalid steps JSON: ${detail}`))
      return
    }
    if (!Array.isArray(parsed) || parsed.length === 0) {
      setCreateError(t(locale, 'steps 必须是非空 JSON 数组。', 'steps must be a non-empty JSON array.'))
      return
    }
    const owner = OWNER_OPTIONS.find(option => option.value === ownerValue)?.key ?? OWNER_OPTIONS[0].key
    const memberProjectIds = new Set(members.map(member => member.projectId))
    const projectIds = new Set<string>()
    for (const raw of parsed) {
      if (raw && typeof raw === 'object') {
        const candidate = (raw as Record<string, unknown>).projectId
        if (typeof candidate === 'string') {
          const trimmed = candidate.trim()
          if (trimmed && memberProjectIds.has(trimmed)) projectIds.add(trimmed)
        }
      }
    }
    const body: P1CreateWorkflowBody = {
      name: nameValue,
      owner,
      ...(projectIds.size > 0 ? { projectIds: [...projectIds] } : {}),
      steps: parsed as P1WorkflowStepDef[],
    }
    setCreateBusy(true)
    setCreateError('')
    setCreateOk('')
    try {
      const result = await createStudioWorkflow(body, createKey.keyFor(JSON.stringify(body)))
      createKey.reset()
      const item = result.item
      setWorkflows(prev => [item, ...prev.filter(workflow => workflow.id !== item.id)])
      setCreateOk(
        t(
          locale,
          `已创建工作流 ${item.id}（v${item.version}，状态 ${item.state}，步骤 ${item.steps.length} 个）。`,
          `Workflow ${item.id} created (v${item.version}, state ${item.state}, ${item.steps.length} steps).`,
        ),
      )
      setName('')
    } catch (caught) {
      setCreateError(p1ErrorMessage(caught, locale))
    } finally {
      setCreateBusy(false)
    }
  }

  async function runWorkflow(workflow: P1WorkflowDefinition) {
    const body = { expectedVersion: workflow.version, conversationId }
    setRunBusyId(workflow.id)
    setRunError('')
    setRunOk('')
    try {
      const result = await createStudioWorkflowRun(
        workflow.id,
        body,
        runKey.keyFor(JSON.stringify([workflow.id, body])),
      )
      runKey.reset()
      setRunOk(
        t(
          locale,
          `已由定义 ${workflow.id} v${workflow.version} 创建运行 ${result.runId}（修订 ${result.revision}，状态 ${result.state}）。`,
          `Run ${result.runId} created from definition ${workflow.id} v${workflow.version} (revision ${result.revision}, state ${result.state}).`,
        ),
      )
      onOpenRun(result.runId)
    } catch (caught) {
      setRunError(p1ErrorMessage(caught, locale))
    } finally {
      setRunBusyId('')
    }
  }

  return (
    <Section
      title={t(locale, '手动工作流定义', 'Manual workflow definitions')}
      subtitle={t(
        locale,
        'POST /studio/workflows 创建（非法 DAG 返回 422 WORKFLOW_GRAPH_INVALID）；运行定义冻结版本并绑定当前会话。',
        'Create via POST /studio/workflows (invalid DAG returns 422 WORKFLOW_GRAPH_INVALID); running a definition freezes its version and binds this conversation.',
      )}
      actions={
        <button type="button" className="studio-p1-btn" onClick={() => void loadWorkflows()} disabled={listLoading}>
          {listLoading ? t(locale, '刷新中…', 'Refreshing…') : t(locale, '刷新列表', 'Refresh list')}
        </button>
      }
    >
      <div className="studio-p1-grid">
        <Field label={t(locale, '名称 name', 'Name')}>
          <input value={name} onChange={event => setName(event.target.value)} placeholder={t(locale, '工作流名称', 'Workflow name')} />
        </Field>
        <Field label="owner">
          <select value={ownerValue} onChange={event => setOwnerValue(event.target.value)}>
            {OWNER_OPTIONS.map(option => (
              <option key={option.value} value={option.value}>
                {option.value}
              </option>
            ))}
          </select>
        </Field>
        <Field
          label={t(locale, 'steps JSON（含 id, title, owner, projectId, output, dependsOn, gate）', 'steps JSON (id, title, owner, projectId, output, dependsOn, gate)')}
          className="studio-p1-field--wide"
          hint={t(
            locale,
            '默认样例使用会话首个成员项目；projectIds 会从步骤的 projectId 去重后一并提交。',
            'The default sample uses the first member project; projectIds are derived from step projectIds.',
          )}
        >
          <textarea
            className="studio-p1-textarea--code"
            rows={12}
            spellCheck={false}
            value={stepsState.text}
            onChange={event => setStepsState({ text: event.target.value, dirty: true })}
          />
        </Field>
      </div>
      <div className="studio-p1-actions">
        <button
          type="button"
          className="studio-p1-btn studio-p1-btn--primary"
          onClick={() => void submitCreate()}
          disabled={createBusy}
        >
          {createBusy ? t(locale, '创建中…', 'Creating…') : t(locale, '创建工作流定义', 'Create workflow')}
        </button>
        <button
          type="button"
          className="studio-p1-btn studio-p1-btn--ghost"
          onClick={() => setStepsState({ text: defaultStepsJson(firstProjectId), dirty: false })}
        >
          {t(locale, '重置步骤样例', 'Reset step sample')}
        </button>
      </div>
      <ErrorNotice message={createError} />
      <OkNotice message={createOk} />

      <h4 className="studio-p1-subhead">{t(locale, '已定义工作流', 'Defined workflows')}</h4>
      <ErrorNotice message={listError} />
      <ErrorNotice message={runError} />
      <OkNotice message={runOk} />
      {listLoading && workflows.length === 0 ? (
        <LoadingLine>{t(locale, '工作流列表加载中…', 'Loading workflows…')}</LoadingLine>
      ) : workflows.length === 0 ? (
        <p className="studio-p1-empty">{t(locale, '暂无工作流定义。', 'No workflow definitions yet.')}</p>
      ) : (
        <ul className="studio-p1-list studio-p1-list--scroll" aria-label={t(locale, '工作流定义列表', 'Workflow definitions')}>
          {workflows.map(workflow => (
            <li key={workflow.id} className="studio-p1-card">
              <div className="studio-p1-card-head">
                <span>
                  <strong>{workflow.name}</strong>{' '}
                  <span className="studio-p1-mono studio-p1-meta">
                    {workflow.id} · v{workflow.version}
                  </span>{' '}
                  <StateBadge state={workflow.state} />
                </span>
                <button
                  type="button"
                  className="studio-p1-btn studio-p1-btn--primary"
                  onClick={() => void runWorkflow(workflow)}
                  disabled={runBusyId !== ''}
                >
                  {runBusyId === workflow.id ? t(locale, '创建运行中…', 'Starting…') : t(locale, '运行定义', 'Run definition')}
                </button>
              </div>
              <div className="studio-p1-kv">
                <span>owner {formatTargetKey(workflow.owner)}</span>
                <span>steps {(workflow.steps ?? []).length}</span>
                {workflow.projectIds && workflow.projectIds.length > 0 ? (
                  <span>projects {workflow.projectIds.join(', ')}</span>
                ) : null}
                <span className="studio-p1-hint">expectedVersion = {workflow.version} · conversationId = {conversationId}</span>
              </div>
              <div className="studio-p1-chips">
                {(workflow.steps ?? []).map(step => (
                  <span key={step.id} className="studio-p1-chip studio-p1-mono">
                    {step.id}
                    {step.gate ? ' · gate' : ''} · {step.projectId} · {step.owner ? formatTargetKey(step.owner) : '—'}
                  </span>
                ))}
              </div>
            </li>
          ))}
        </ul>
      )}
    </Section>
  )
}
