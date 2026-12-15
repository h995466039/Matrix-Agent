import type { DiffFile, MissionInterface } from '../../types'
import { extractContractFields } from './contractTests'

export type FieldImpactRole = 'producer' | 'consumer' | 'owner'
export type FieldImpactSeverity = 'high' | 'medium' | 'low'

export interface ContractFieldImpact {
  interfaceId: string
  topic: string
  state: MissionInterface['state']
  role: FieldImpactRole
  fields: string[]
  touched: string[]
  untouched: string[]
  severity: FieldImpactSeverity
  contractFileTouched: boolean
}

const CONTRACT_FILE =
  /(?:^|[/\\])(?:openapi|swagger|schema|contracts?|proto|graphql)(?:[/\\.]|$)|\.(?:proto|graphql|avsc)$/i

function isChangedLine(line: string): boolean {
  if (!line.startsWith('+') && !line.startsWith('-')) return false
  return !line.startsWith('+++') && !line.startsWith('---')
}

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
}

function collectDiffText(diffFiles: DiffFile[]): { tokens: Set<string>; lines: string[] } {
  const tokens = new Set<string>()
  const lines: string[] = []
  for (const file of diffFiles) {
    for (const line of file.hunks.split(/\r?\n/)) {
      if (!isChangedLine(line)) continue
      lines.push(line)
      const matches = line.match(/[A-Za-z_$][\w$]*/g)
      if (!matches) continue
      for (const token of matches) {
        if (token.length >= 3) tokens.add(token)
      }
    }
  }
  return { tokens, lines }
}

/**
 * Maps a repository's latest diff tokens to the fields declared by the
 * contracts it owns or consumes. Deterministic and local: the result is a
 * review hint, not a claim that the contract actually changed.
 */
export function buildContractFieldImpacts(
  interfaces: MissionInterface[],
  repoCode: string,
  diffFiles: DiffFile[],
): ContractFieldImpact[] {
  const code = repoCode.toUpperCase()
  const { tokens, lines } = collectDiffText(diffFiles)
  const contractFileTouched = diffFiles.some((file) => CONTRACT_FILE.test(file.path))
  const impacts: ContractFieldImpact[] = []

  for (const iface of interfaces) {
    const from = iface.fromProjectCode.toUpperCase()
    const to = iface.toProjectCode.toUpperCase()
    const owner = iface.ownerProjectCode.toUpperCase()
    let role: FieldImpactRole | null = null
    if (from === code) role = 'producer'
    else if (to === code) role = 'consumer'
    else if (owner === code) role = 'owner'
    if (!role) continue

    const fields = extractContractFields(iface.contractContent)
    if (fields.length === 0) continue

    const touched = fields.filter((field) => {
      const colon = new RegExp(`(?:^|[^\\w])["']?${escapeRegExp(field)}["']?\\s*:`)
      if (lines.some((line) => colon.test(line))) return true
      return field.length >= 3 && tokens.has(field)
    })
    const untouched = fields.filter((field) => !touched.includes(field))
    const severity: FieldImpactSeverity =
      touched.length > 0
        ? iface.state === 'changed' || iface.state === 'conflict' || role === 'producer'
          ? 'high'
          : 'medium'
        : contractFileTouched
          ? 'medium'
          : 'low'

    impacts.push({
      interfaceId: iface.id,
      topic: iface.topic,
      state: iface.state,
      role,
      fields,
      touched,
      untouched,
      severity,
      contractFileTouched,
    })
  }

  const rank: Record<FieldImpactSeverity, number> = { high: 0, medium: 1, low: 2 }
  return impacts.toSorted(
    (left, right) =>
      rank[left.severity] - rank[right.severity] || left.topic.localeCompare(right.topic),
  )
}

export function fieldImpactSummary(
  impacts: ContractFieldImpact[],
  repoCode: string,
  locale: 'zh' | 'en',
): string {
  const zh = locale === 'zh'
  const lines = [
    zh ? `# 字段级契约影响 · ${repoCode}` : `# Field-level contract impact · ${repoCode}`,
    '',
  ]
  if (impacts.length === 0) {
    lines.push(zh ? '未发现关联契约。' : 'No related contracts.')
    return lines.join('\n')
  }
  for (const impact of impacts) {
    lines.push(`## ${impact.topic} (${impact.role}, ${impact.state})`)
    lines.push(
      zh
        ? `契约字段：${impact.fields.join(', ')}`
        : `Contract fields: ${impact.fields.join(', ')}`,
    )
    lines.push(
      zh
        ? `改动触及：${impact.touched.length > 0 ? impact.touched.join(', ') : '无'}`
        : `Touched: ${impact.touched.length > 0 ? impact.touched.join(', ') : 'none'}`,
    )
    lines.push(
      zh
        ? `未触及：${impact.untouched.length > 0 ? impact.untouched.join(', ') : '无'}`
        : `Untouched: ${impact.untouched.length > 0 ? impact.untouched.join(', ') : 'none'}`,
    )
    lines.push('')
  }
  return lines.join('\n')
}
