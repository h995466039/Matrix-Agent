import type { DiffFile } from './types.js'

export interface ContractAssessment {
  affected: DiffFile[]
  filesTouched: number
  insertions: number
  deletions: number
  impact: string
  impactEn: string
  manifest: string
}

const CONTRACT_PATTERNS: Array<{ pattern: RegExp; label: string }> = [
  { pattern: /(^|\/)openapi\.(ya?ml|json)$/i, label: 'OpenAPI' },
  { pattern: /(^|\/)swagger\.(ya?ml|json)$/i, label: 'Swagger' },
  { pattern: /\.proto$/i, label: 'Protobuf' },
  { pattern: /\.(graphql|gql)$/i, label: 'GraphQL' },
  { pattern: /(^|\/)contracts?\//i, label: 'Contract directory' },
  { pattern: /(^|\/)schema\.(ya?ml|json)$/i, label: 'Schema' },
  { pattern: /\.schema\.(ya?ml|json)$/i, label: 'Schema' },
  { pattern: /(^|\/)(api|interface|contract)[^/]*\.(d\.ts|ts)$/i, label: 'Interface definition' },
  { pattern: /(^|\/)migrations?\//i, label: 'Database migration' },
]

export function isContractFile(filePath: string): string | undefined {
  return CONTRACT_PATTERNS.find((entry) => entry.pattern.test(filePath))?.label
}

export function assessContractImpact(
  diffFiles: DiffFile[],
  runId: string,
  baseCommit: string,
): ContractAssessment {
  const affected = diffFiles.filter((file) => Boolean(isContractFile(file.path)))
  const filesTouched = affected.length
  const insertions = affected.reduce((sum, file) => sum + file.additions, 0)
  const deletions = affected.reduce((sum, file) => sum + file.deletions, 0)

  if (filesTouched === 0) {
    return {
      affected,
      filesTouched,
      insertions,
      deletions,
      impact: '未检测到跨仓契约文件变更。',
      impactEn: 'No cross-repository contract file changes were detected.',
      manifest: JSON.stringify(
        { runId, baseCommit, generatedAt: new Date().toISOString(), affected: [] },
        null,
        2,
      ),
    }
  }

  const labels = [
    ...new Set(
      affected
        .map((file) => isContractFile(file.path))
        .filter((label): label is string => Boolean(label)),
    ),
  ]
  const names = affected
    .slice(0, 6)
    .map((file) => `${file.path} (+${file.additions}/-${file.deletions})`)
    .join('、')
  const suffix = affected.length > 6 ? ` 等 ${affected.length} 个文件` : ''
  const impact = `检测到 ${filesTouched} 个契约文件变更（${labels.join(' / ')}）：${names}${suffix}。需完成异构交叉审查与契约变更确认。`
  const impactEn = `${filesTouched} contract file change(s) detected (${labels.join(' / ')}): ${affected
    .slice(0, 6)
    .map((file) => `${file.path} (+${file.additions}/-${file.deletions})`)
    .join(', ')}${affected.length > 6 ? ` and ${affected.length - 6} more` : ''}. Cross-review and contract-change confirmation are required.`

  const manifest = JSON.stringify(
    {
      runId,
      baseCommit,
      generatedAt: new Date().toISOString(),
      filesTouched,
      insertions,
      deletions,
      affected: affected.map((file) => ({
        path: file.path,
        kind: isContractFile(file.path),
        status: file.status,
        additions: file.additions,
        deletions: file.deletions,
      })),
    },
    null,
    2,
  )

  return { affected, filesTouched, insertions, deletions, impact, impactEn, manifest }
}
