import type { ProposalContent } from '../../api'
import type { Brief, BriefContent, Project, Proposal, WorkPackage } from '../../types'

export type Translate = (zh: string, en: string) => string

export function cleanList(lines: string[]) {
  return lines.map(line => line.trim()).filter(Boolean)
}

export function briefContent(brief?: BriefContent): BriefContent {
  return {
    goal: brief?.goal.trim() ?? '', constraints: cleanList(brief?.constraints ?? []),
    exclusions: cleanList(brief?.exclusions ?? []), acceptance: cleanList(brief?.acceptance ?? []),
    openQuestions: cleanList(brief?.openQuestions ?? []),
  }
}

export function createPackage(brief: Brief, project: Project, translate: Translate): WorkPackage {
  const scope = `${project.code} · ${brief.goal.replace(/\s+/g, ' ')}`
  return {
    packageId: `WP-${crypto.randomUUID()}`, title: scope.slice(0, 200), projectId: project.id,
    role: translate(`${project.code} 仓库负责人`, `${project.code} maintainer`),
    inputs: [], dependsOn: [], autonomy: '', deliverables: [scope.slice(0, 2000)],
    acceptance: [...brief.acceptance], stepIds: [],
  }
}

export function proposalContent(draft: ProposalContent): ProposalContent {
  return {
    contracts: cleanList(draft.contracts), rationale: draft.rationale.trim(),
    workPackages: draft.workPackages.map(item => ({
      ...item, title: item.title.trim(), role: item.role.trim(), autonomy: item.autonomy.trim(),
      inputs: cleanList(item.inputs), deliverables: cleanList(item.deliverables),
      acceptance: cleanList(item.acceptance), stepIds: [],
    })),
  }
}

export function downstream(packages: WorkPackage[], packageId: string) {
  const affected = new Set([packageId])
  for (let pass = 0; pass < packages.length; pass++) {
    const size = affected.size
    for (const item of packages) {
      if (item.dependsOn.some(id => affected.has(id))) affected.add(item.packageId)
    }
    if (size === affected.size) break
  }
  affected.delete(packageId)
  return affected
}

function text(value: string | string[]) {
  return (Array.isArray(value) ? value.toSorted().join(' · ') : value) || '—'
}

export function proposalDiff(previous: Proposal, current: Proposal, translate: Translate) {
  const changed: string[] = []
  const compare = (label: string, before: string | string[], after: string | string[]) => {
    if (text(before) !== text(after)) changed.push(`${label} · ${text(before)} → ${text(after)}`)
  }
  compare(translate('目标', 'Goal'), previous.brief.goal, current.brief.goal)
  compare(translate('约束', 'Constraints'), previous.brief.constraints, current.brief.constraints)
  compare(translate('排除项', 'Exclusions'), previous.brief.exclusions, current.brief.exclusions)
  compare(translate('验收条件', 'Acceptance'), previous.brief.acceptance, current.brief.acceptance)
  compare(translate('待决问题', 'Questions'), previous.brief.openQuestions, current.brief.openQuestions)
  compare(translate('契约', 'Contracts'), previous.contracts, current.contracts)
  compare(translate('取舍', 'Rationale'), previous.rationale, current.rationale)
  for (const old of previous.workPackages) {
    if (!current.workPackages.some(item => item.packageId === old.packageId)) {
      changed.push(`${translate('移除', 'Removed')} · ${old.title}`)
    }
  }
  for (const item of current.workPackages) {
    const old = previous.workPackages.find(candidate => candidate.packageId === item.packageId)
    if (!old) {
      changed.push(`${translate('新增', 'Added')} · ${item.title}`)
      continue
    }
    const count = changed.length
    const fields = {
      title: translate('标题', 'Title'), projectId: translate('仓库', 'Repo'), role: translate('角色', 'Role'),
      agentId: 'Agent', inputs: translate('输入', 'Inputs'), dependsOn: translate('硬前置', 'Prerequisites'),
      autonomy: translate('自主范围', 'Autonomy'), deliverables: translate('交回物', 'Deliverables'), acceptance: translate('验收条件', 'Acceptance'),
    }
    for (const key of Object.keys(fields) as Array<keyof typeof fields>) {
      compare(`${item.title} / ${fields[key]}`, old[key] ?? '', item[key] ?? '')
    }
    if (changed.length > count) {
      const ids = downstream(current.workPackages, item.packageId)
      const titles = current.workPackages.filter(child => ids.has(child.packageId)).map(child => child.title)
      if (titles.length) changed.push(`${translate('受影响的下游', 'Affected downstream')} · ${titles.join(' · ')}`)
    }
  }
  return changed
}
