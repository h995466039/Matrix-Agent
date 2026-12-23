import { useEffect, useId, useState } from 'react'
import {
  createStudioWorkflowPlan,
  listLegacySpaces,
  p1ErrorMessage,
  type P1LegacySpace,
  type P1Projection,
  type P1ProjectionMember,
  type P1WorkflowPlanBody,
} from './p1Api'
import {
  CheckField,
  ErrorNotice,
  Field,
  OkNotice,
  Section,
  StateBadge,
  t,
  useWriteKey,
  type P1Locale,
} from './p1Ui'

const EMPTY_MEMBERS: P1ProjectionMember[] = []

type ScopeMode = 'selected' | 'all' | 'auto'
type ApprovalMode = 'auto' | 'before_summary' | 'none'

interface WorkflowPlansSectionProps {
  locale: P1Locale
  conversationId: string
  projection: P1Projection | null
  onRunCreated: (runId: string) => void
}

export function WorkflowPlansSection({
  locale,
  conversationId,
  projection,
  onRunCreated,
}: WorkflowPlansSectionProps) {
  const uid = useId()
  const spaceListId = `${uid}-spaces`
  const members = projection?.members ?? EMPTY_MEMBERS

  const [goal, setGoal] = useState('')
  const [spaceId, setSpaceId] = useState('')
  const [scopeMode, setScopeMode] = useState<ScopeMode>('selected')
  const [projectChoice, setProjectChoice] = useState<Record<string, boolean>>({})
  const [approval, setApproval] = useState<ApprovalMode>('auto')
  const [execute, setExecute] = useState(false)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  const [ok, setOk] = useState('')
  const [result, setResult] = useState<{ runId: string; revision: number; state: string } | null>(null)
  const [legacySpaces, setLegacySpaces] = useState<P1LegacySpace[]>([])
  const planKey = useWriteKey()

  useEffect(() => {
    let cancelled = false
    void (async () => {
      try {
        const data = await listLegacySpaces()
        if (!cancelled) setLegacySpaces(Array.isArray(data.items) ? data.items : [])
      } catch {
        if (!cancelled) setLegacySpaces([])
      }
    })()
    return () => {
      cancelled = true
    }
  }, [])

  async function submit() {
    const goalValue = goal.trim()
    if (!goalValue) {
      setError(t(locale, '请填写 goal。', 'goal is required.'))
      return
    }
    const selected = members
      .filter(member => projectChoice[member.projectId] ?? true)
      .map(member => member.projectId)
    if (scopeMode === 'selected' && selected.length === 0) {
      setError(t(locale, 'selected 范围至少选择一个项目。', 'Select at least one project for selected scope.'))
      return
    }
    const spaceValue = spaceId.trim()
    const body: P1WorkflowPlanBody = {
      conversationId,
      goal: goalValue,
      ...(spaceValue ? { spaceId: spaceValue } : {}),
      scope: {
        mode: scopeMode,
        ...(scopeMode !== 'all' && selected.length > 0 ? { projectIds: selected } : {}),
      },
      workers: { mode: 'auto' },
      approval,
      execute,
    }
    setBusy(true)
    setError('')
    setOk('')
    setResult(null)
    try {
      const data = await createStudioWorkflowPlan(body, planKey.keyFor(JSON.stringify(body)))
      planKey.reset()
      setResult(data)
      setOk(
        t(
          locale,
          `已创建运行 ${data.runId}（修订 ${data.revision}，状态 ${data.state}）。`,
          `Run ${data.runId} created (revision ${data.revision}, state ${data.state}).`,
        ),
      )
      onRunCreated(data.runId)
    } catch (caught) {
      setError(p1ErrorMessage(caught, locale))
    } finally {
      setBusy(false)
    }
  }

  return (
    <Section
      title={t(locale, 'AI 工作流计划', 'AI workflow plan')}
      subtitle={t(
        locale,
        'POST /studio/workflow-plans：无 ID 先建空会话；execute=false 仅规划，execute=true 通过检查后派发。',
        'POST /studio/workflow-plans: creates an empty conversation when needed; execute=false plans only, execute=true dispatches after checks.',
      )}
    >
      <div className="studio-p1-grid">
        <Field label="goal" className="studio-p1-field--wide">
          <textarea
            rows={2}
            value={goal}
            onChange={event => setGoal(event.target.value)}
            placeholder={t(locale, '编排目标（1–4000 字符）', 'Goal (1–4000 chars)')}
          />
        </Field>
        <Field
          label="spaceId"
          hint={t(
            locale,
            '后端按旧版 /spaces 校验此 ID（studio/spaces 的 ID 可能不被接受）；可点选下方候选。',
            'Backend resolves this against legacy /spaces (studio space IDs may not be accepted); click a suggestion below.',
          )}
        >
          <input
            list={spaceListId}
            value={spaceId}
            onChange={event => setSpaceId(event.target.value)}
            placeholder="SPC-..."
          />
        </Field>
        <datalist id={spaceListId}>
          {legacySpaces.map(space => (
            <option key={space.id} value={space.id}>
              {space.name ?? space.id}
            </option>
          ))}
        </datalist>
        <Field label={t(locale, 'scope.mode', 'scope.mode')}>
          <select value={scopeMode} onChange={event => setScopeMode(event.target.value as ScopeMode)}>
            <option value="selected">selected</option>
            <option value="all">all</option>
            <option value="auto">auto</option>
          </select>
        </Field>
        <Field label={t(locale, 'workers.mode', 'workers.mode')}>
          <input value="auto" readOnly aria-readonly="true" />
        </Field>
        <Field label={t(locale, 'approval', 'approval')}>
          <select value={approval} onChange={event => setApproval(event.target.value as ApprovalMode)}>
            <option value="auto">auto</option>
            <option value="before_summary">before_summary</option>
            <option value="none">none</option>
          </select>
        </Field>
      </div>

      {legacySpaces.length > 0 ? (
        <div className="studio-p1-chips">
          {legacySpaces.slice(0, 8).map(space => (
            <button
              key={space.id}
              type="button"
              className={`studio-p1-chip studio-p1-chip--btn${spaceId === space.id ? ' is-selected' : ''}`}
              onClick={() => setSpaceId(space.id)}
            >
              {space.name ?? space.id} · <span className="studio-p1-mono">{space.id}</span>
            </button>
          ))}
        </div>
      ) : null}

      <fieldset className="studio-p1-fieldset">
        <legend>
          {t(locale, '范围项目（来自会话成员）', 'Scope projects (from conversation members)')}
          {scopeMode === 'all' ? ` · ${t(locale, 'all 模式使用空间全部项目', 'all uses every space project')}` : ''}
        </legend>
        {members.length === 0 ? (
          <p className="studio-p1-empty">{t(locale, '会话投影尚未加载成员项目。', 'Conversation member projects are not loaded yet.')}</p>
        ) : (
          <div className="studio-p1-checks">
            {members.map(member => (
              <CheckField
                key={member.projectId}
                label={`${member.projectCode} · ${member.projectName} (${member.projectId})`}
                checked={projectChoice[member.projectId] ?? true}
                disabled={scopeMode === 'all'}
                onChange={checked =>
                  setProjectChoice(prev => ({ ...prev, [member.projectId]: checked }))
                }
              />
            ))}
          </div>
        )}
      </fieldset>

      <div className="studio-p1-actions">
        <CheckField
          label={t(locale, 'execute（立即执行；false 仅生成 planned 运行）', 'execute (dispatch now; false only plans)')}
          checked={execute}
          onChange={setExecute}
        />
        <button
          type="button"
          className="studio-p1-btn studio-p1-btn--primary"
          onClick={() => void submit()}
          disabled={busy}
        >
          {busy ? t(locale, '提交中…', 'Submitting…') : t(locale, '创建编排计划', 'Create workflow plan')}
        </button>
      </div>

      <ErrorNotice message={error} />
      <OkNotice message={ok} />
      {result ? (
        <div className="studio-p1-kv">
          <span className="studio-p1-mono">{result.runId}</span>
          <StateBadge state={result.state} />
          <span>revision {result.revision}</span>
        </div>
      ) : null}
    </Section>
  )
}
