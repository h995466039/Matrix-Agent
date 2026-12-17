import { useRef, useState } from 'react'
import { ArrowDownRight, ArrowRight, ArrowUpLeft, Check, CircleHelp, FilePenLine, Layers3, ListChecks, Plus, Rocket, Save, Trash2 } from 'lucide-react'
import type { ProposalContent } from '../../api'
import { useLocale } from '../../LocaleContext'
import { useTabState } from '../../state/useTabState'
import type { Brief, BriefContent, CustomAgent, Project, WorkPackage } from '../../types'
import { AgentBadge } from '../AgentBadge'
import { useConfirm } from '../ui/ConfirmDialog'
import { cleanList, createPackage, downstream } from './model'

function ListField({ title, hint, lines, onChange, required, layer }: {
  title: string; hint?: string; lines: string[]; onChange: (lines: string[]) => void; required?: boolean; layer?: keyof BriefContent
}) {
  const { t: translate } = useLocale()
  return <label className="bp-field" data-field={layer}>
    <span>{title}{required && ' *'}</span>
    <textarea rows={2} required={required} value={lines.join('\n')} placeholder={hint ?? translate('每行一项', 'One item per line')}
      onChange={event => onChange(event.target.value.split('\n'))} />
  </label>
}

interface BriefFormProps {
  value: BriefContent
  base?: Brief
  onChange: (value: BriefContent) => void
  onSave: (propose: boolean) => void
  onCancel?: () => void
  onQuickTask?: () => void
}

export function BriefForm({ base, value, onChange, onSave, onCancel, onQuickTask }: BriefFormProps) {
  const { t: translate } = useLocale()
  const [propose, setPropose] = useTabState('blueprint:propose', false)
  const patch = (changes: Partial<BriefContent>) => onChange({ ...value, ...changes })
  return <form className="bp-panel bp-stack bp-brief" onSubmit={event => { event.preventDefault(); onSave(propose) }}>
    <div className="bp-line">
      <h2><FilePenLine size={17} />{base ? translate(`修订需求 v${base.revision}`, `Revise brief v${base.revision}`) : translate('新建需求', 'New brief')}</h2>
      <small>{translate('手动填写 · 不调用引擎', 'Manual · No engine calls')}</small>
    </div>
    <label className="bp-field bp-goal" data-field="goal"><span>{translate('交付目标', 'Goal')} *</span>
      <textarea required maxLength={4000} rows={3} value={value.goal} onChange={event => patch({ goal: event.target.value })}
        placeholder={translate('希望为谁交付什么？例如，结算失败时保留购物车，支持手动重试。', 'Who needs what? For example, keep the cart after a failed checkout and allow a manual retry.')} />
    </label>
    <div className="bp-grid">
      <ListField layer="constraints" title={translate('已定约束', 'Constraints')} hint={translate('必须遵守的边界，每行一项', 'Required boundaries, one per line')} lines={value.constraints} onChange={constraints => patch({ constraints })} />
      <ListField layer="exclusions" title={translate('排除项', 'Out of scope')} hint={translate('本轮不做什么？', 'What is explicitly excluded?')} lines={value.exclusions} onChange={exclusions => patch({ exclusions })} />
      <ListField layer="acceptance" title={translate('验收条件', 'Acceptance criteria')} hint={translate('如何验证结果？每行一项', 'How will it be tested? One per line')} lines={value.acceptance} onChange={acceptance => patch({ acceptance })} />
      <ListField layer="openQuestions" title={translate('待决问题', 'Open questions')} hint={translate('哪些决定仍需确认？', 'What still needs a decision?')} lines={value.openQuestions} onChange={openQuestions => patch({ openQuestions })} />
    </div>
    <div className="bp-choices" role="group" aria-label={translate('推进方式', 'Planning depth')}>
      <button type="button" aria-pressed={!propose} onClick={() => setPropose(false)}><CircleHelp size={16} />{translate('先澄清目标', 'Clarify first')}</button>
      <button type="button" aria-pressed={propose} onClick={() => setPropose(true)}><Layers3 size={16} />{translate('先拟分工', 'Draft packages')}</button>
    </div>
    <p>{propose ? translate('保存需求后，按每个仓库起草一个工作包。模板可编辑，不会创建任务。', 'Save the brief and draft an editable package for each repository. No task is created.')
      : translate('只保存需求版本，可稍后继续分工。不会创建任务。', 'Save a version now and assign work later. No task is created.')}</p>
    <div className="bp-line bp-actions">
      {onQuickTask && <button type="button" className="bp-btn" onClick={onQuickTask}><Rocket size={15} />{translate('快速建任务', 'Quick task')}</button>}
      {onCancel && <button type="button" className="bp-btn" onClick={onCancel}>{translate('取消', 'Cancel')}</button>}
      <button className="bp-btn bp-primary" disabled={!value.goal.trim()} type="submit"><Save size={15} />{propose
        ? translate('保存并拟分工', 'Save & draft') : base ? translate('保存新版本', 'Save revision') : translate('保存需求', 'Save brief')}</button>
    </div>
  </form>
}

export interface Roster {
  projects: Project[]
  agents: CustomAgent[]
}

export function PackageList({ projects, agents, items, selected, onSelect, editing }: Roster & {
  items: WorkPackage[]; selected?: string; onSelect: (id: string) => void; editing?: boolean
}) {
  const { t: translate } = useLocale()
  const active = items.find(item => item.packageId === selected)
  return <div className="bp-packets">
    {items.map((item, index) => {
      const agent = agents.find(candidate => candidate.id === item.agentId)
      const code = projects.find(project => project.id === item.projectId)?.code ?? item.projectId
      const name = agent ? translate(agent.name, agent.nameEn || agent.name) : item.agentId || translate('尚未指派', 'Unassigned')
      const incomplete = editing && (!item.title.trim() || !item.role.trim() || !cleanList(item.deliverables).length || !cleanList(item.acceptance).length)
      const relation = active?.dependsOn.includes(item.packageId) ? 'upstream'
        : selected && item.dependsOn.includes(selected) ? 'downstream' : undefined
      return <button type="button" key={item.packageId} className="bp-package" data-relation={relation} aria-pressed={item.packageId === selected} onClick={() => onSelect(item.packageId)}>
        <span className="bp-track">{String(index + 1).padStart(2, '0')}</span>
        <AgentBadge agentId={agent?.id} name={name} accent={agent?.accent} icon={agent?.icon} showCopy={false} />
        <span className="bp-package-name"><strong>{item.title || translate('未命名工作包', 'Untitled package')}</strong>
          <small>{relation && <span className="bp-relation">{relation === 'upstream'
            ? <><ArrowUpLeft size={13} />{translate('硬前置', 'Prerequisite')}</>
            : <><ArrowDownRight size={13} />{translate('直接下游', 'Direct dependent')}</>}</span>}{code} · {name} {agent && ` / ${agent.harness}`}</small>
        </span>
        <span className="bp-tag" data-wait={!!incomplete}>{incomplete ? translate('待补充', 'Incomplete')
          : item.stepIds.length ? translate(`${item.stepIds.length} 步`, `${item.stepIds.length} steps`)
            : item.dependsOn.length ? translate(`${item.dependsOn.length} 个前置`, `${item.dependsOn.length} prerequisites`) : translate('无前置', 'Independent')}</span>
      </button>
    })}
  </div>
}

interface PackageFormProps extends Roster {
  brief: Brief
  draft: ProposalContent
  onChange: (draft: ProposalContent) => void
  onSave: () => void
  onCancel: () => void
}

export function PackageForm({ brief, projects, agents, draft, onChange, onSave, onCancel }: PackageFormProps) {
  const { t: translate } = useLocale()
  const confirm = useConfirm()
  const [selection, setSelection] = useState('')
  const editor = useRef<HTMLDivElement>(null)
  const items = draft.workPackages
  const item = items.find(candidate => candidate.packageId === selection) ?? items[0]
  const project = projects.find(candidate => candidate.id === item?.projectId)
  const blocked = downstream(items, item?.packageId ?? '')
  const change = (patch: Partial<WorkPackage>) => onChange({
    ...draft, workPackages: items.map(candidate => candidate === item ? { ...item, ...patch } : candidate),
  })
  const select = (id: string) => {
    setSelection(id)
    if (editor.current && editor.current.getBoundingClientRect().top > window.innerHeight * 0.6) editor.current.scrollIntoView({ block: 'start' })
  }
  const add = () => {
    const target = projects.find(candidate => !items.some(entry => entry.projectId === candidate.id)) ?? projects[0]
    if (!target) return
    const created = createPackage(brief, target, translate)
    onChange({ ...draft, workPackages: [...items, created] })
    select(created.packageId)
  }
  const remove = async () => {
    if (!await confirm({ title: translate('移除工作包？', 'Remove package?'), body: translate(`将从草案移除「${item.title}」及引用它的硬前置。`, `Remove “${item.title}” and its prerequisite links from the draft.`),
      confirmLabel: translate('移除', 'Remove'), cancelLabel: translate('取消', 'Cancel'), danger: true })) return
    onChange({ ...draft, workPackages: items.filter(candidate => candidate !== item).map(candidate => ({
      ...candidate, dependsOn: candidate.dependsOn.filter(id => id !== item.packageId),
    })) })
    setSelection('')
  }
  return <form className="bp-columns bp-edit" onSubmit={event => { event.preventDefault(); onSave() }}>
    <section className="bp-panel bp-stack">
      <div className="bp-line"><h2><Layers3 size={17} />{translate('分工草案', 'Draft packages')} · {items.length}</h2>
        <button type="button" className="bp-btn" disabled={items.length >= 64 || !projects.length} onClick={add}><Plus size={15} />{translate('新增工作包', 'Add package')}</button>
      </div>
      <p>{translate('按仓库起草，逐包核对责任与验收。顺序不代表执行先后。', 'Review each repository’s role and acceptance criteria. List order does not set dependencies.')}</p>
      <PackageList projects={projects} agents={agents} items={items} selected={item?.packageId} onSelect={select} editing />
      <ListField title={translate('契约引用', 'Contract references')} lines={draft.contracts} onChange={contracts => onChange({ ...draft, contracts })} />
      <label className="bp-field">{translate('分工依据与取舍', 'Rationale and trade-offs')}
        <textarea rows={2} maxLength={2000} value={draft.rationale} onChange={event => onChange({ ...draft, rationale: event.target.value })} />
      </label>
    </section>
    {item && <div className="bp-panel bp-stack bp-editor" ref={editor}>
      <span className="bp-scan" aria-hidden="true" key={item.packageId} />
      <div className="bp-line"><h2><ListChecks size={17} />{translate('编辑工作包', 'Edit package')}</h2>
        <button className="bp-btn bp-danger" type="button" onClick={() => void remove()}><Trash2 size={15} />{translate('移除', 'Remove')}</button>
      </div>
      <label className="bp-field">{translate('结果标题', 'Result title')} *<input maxLength={200} required value={item.title} onChange={event => change({ title: event.target.value })} /></label>
      <div className="bp-grid">
        <label className="bp-field">{translate('目标仓库', 'Repository')} *<select required value={project?.id ?? ''} onChange={event => change({ projectId: event.target.value, agentId: undefined })}>
          {!project && <option value="">{translate('重新选择仓库', 'Select a repository')}</option>}
          {projects.map(candidate => <option key={candidate.id} value={candidate.id}>{candidate.code}</option>)}
        </select></label>
        <label className="bp-field">{translate('拟指派 Agent', 'Proposed agent')}<select value={item.agentId ?? ''} onChange={event => change({ agentId: event.target.value || undefined })}>
          <option value="">{translate('尚未指派', 'Unassigned')}</option>
          {item.agentId && !agents.some(agent => agent.id === item.agentId) && <option value={item.agentId} disabled>{item.agentId}</option>}
          {agents.map(agent => <option key={agent.id} value={agent.id} disabled={!agent.enabled || !project?.allowedHarnesses.includes(agent.harness)}>{translate(agent.name, agent.nameEn || agent.name)} · {agent.harness}</option>)}
        </select></label>
      </div>
      <label className="bp-field">{translate('责任角色', 'Responsible role')} *<input maxLength={200} required value={item.role} onChange={event => change({ role: event.target.value })} /></label>
      <ListField title={translate('输入材料', 'Inputs')} lines={item.inputs} onChange={inputs => change({ inputs })} />
      {items.length > 1 && <fieldset className="bp-deps"><legend>{translate('硬前置 · 不允许循环', 'Prerequisites · No cycles')}</legend>
        {items.filter(candidate => candidate !== item).map(candidate => <label key={candidate.packageId}>
          <input type="checkbox" checked={item.dependsOn.includes(candidate.packageId)} disabled={blocked.has(candidate.packageId)} onChange={event => change({
            dependsOn: event.target.checked ? [...item.dependsOn, candidate.packageId] : item.dependsOn.filter(id => id !== candidate.packageId),
          })} />{candidate.title || candidate.packageId}
        </label>)}
      </fieldset>}
      <label className="bp-field">{translate('自主决定范围', 'Autonomy')}<textarea rows={2} maxLength={2000} value={item.autonomy} onChange={event => change({ autonomy: event.target.value })} /></label>
      <ListField title={translate('交回物', 'Deliverables')} required lines={item.deliverables} onChange={deliverables => change({ deliverables })} />
      <ListField title={translate('验收条件', 'Acceptance criteria')} required lines={item.acceptance} onChange={acceptance => change({ acceptance })} />
    </div>}
    <div className="bp-panel bp-line bp-actions bp-wide">
      <small><Check size={15} />{translate('只保存版本，不调用引擎或执行代码。', 'Save only. No engine calls or code execution.')}</small>
      <button type="button" className="bp-btn" onClick={onCancel}>{translate('取消', 'Cancel')}</button>
      <button type="submit" className="bp-btn bp-primary" disabled={!items.length}>{translate('保存分工', 'Save proposal')}<ArrowRight size={16} /></button>
    </div>
  </form>
}
