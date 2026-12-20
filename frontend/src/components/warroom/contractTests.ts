import type { MissionInterface } from '../../types'

export interface ContractTestCase {
  id: string
  name: string
  kind: 'contract' | 'schema' | 'error' | 'compat' | 'security'
  detail: string
}

export interface ContractTestPlan {
  interfaceId: string
  topic: string
  title: string
  fields: string[]
  cases: ContractTestCase[]
  markdown: string
}

const SCHEMA_KEYWORDS = new Set([
  '$ref',
  '$schema',
  'additionalProperties',
  'allOf',
  'anyOf',
  'default',
  'deprecated',
  'description',
  'enum',
  'example',
  'examples',
  'exclusiveMaximum',
  'exclusiveMinimum',
  'format',
  'items',
  'maxItems',
  'maxLength',
  'maximum',
  'minItems',
  'minLength',
  'minimum',
  'multipleOf',
  'not',
  'nullable',
  'oneOf',
  'pattern',
  'properties',
  'readOnly',
  'required',
  'title',
  'type',
  'uniqueItems',
  'writeOnly',
])

function looksLikeSchema(value: Record<string, unknown>): boolean {
  if ('$schema' in value || 'properties' in value) return true
  const keys = Object.keys(value)
  return keys.length > 0 && keys.every((key) => SCHEMA_KEYWORDS.has(key))
}

export function extractContractFields(contractContent: string): string[] {
  const content = contractContent.trim()
  if (!content) return []
  if (content.startsWith('{') || content.startsWith('[')) {
    try {
      const parsed: unknown = JSON.parse(content)
      const fields = new Set<string>()
      const walk = (value: unknown, depth: number) => {
        if (fields.size >= 12 || depth > 3 || value === null) return
        if (Array.isArray(value)) {
          for (const item of value.slice(0, 3)) walk(item, depth + 1)
          return
        }
        if (typeof value !== 'object') return
        const record = value as Record<string, unknown>
        if (looksLikeSchema(record)) {
          walk(record.properties, depth + 1)
          if ('items' in record) walk(record.items, depth + 1)
          return
        }
        for (const [key, nested] of Object.entries(record)) {
          if (fields.size >= 12) return
          fields.add(key)
          walk(nested, depth + 1)
        }
      }
      walk(parsed, 0)
      return [...fields]
    } catch {
      // Fall through to a lightweight key scan for non-JSON contracts.
    }
  }
  const fields = new Set<string>()
  for (const line of content.split(/\r?\n/)) {
    const match = /^\s*[-*]?\s*([A-Za-z_][\w.-]*)\s*[:=]/.exec(line)
    if (match?.[1]) fields.add(match[1])
    if (fields.size >= 12) break
  }
  return [...fields]
}

/**
 * Turns an interface contract into a deterministic, reviewable test plan.
 * It never calls an engine: the plan is a local artifact the user can copy,
 * paste into the repository or store in mission memory.
 */
export function buildContractTestPlan(
  iface: MissionInterface,
  locale: 'zh' | 'en',
): ContractTestPlan {
  const zh = locale === 'zh'
  const fields = extractContractFields(iface.contractContent)
  const producer = iface.fromProjectCode.toUpperCase()
  const consumer = iface.toProjectCode.toUpperCase()
  const owner = iface.ownerProjectCode.toUpperCase()
  const checksum = iface.contractChecksum.slice(0, 12) || '—'
  const fieldLabel = fields.length > 0 ? fields.join(', ') : zh ? '响应体' : 'response body'

  const cases: ContractTestCase[] = [
    {
      id: 'snapshot',
      kind: 'contract',
      name: zh ? '契约快照与版本' : 'Contract snapshot & version',
      detail: zh
        ? `断言版本为 v${iface.version}、校验和以 ${checksum} 开头，防止未声明的契约漂移。`
        : `Assert version v${iface.version} and checksum prefix ${checksum} so undeclared drift fails fast.`,
    },
    {
      id: 'producer',
      kind: 'schema',
      name: zh ? `${producer} 响应结构` : `${producer} response shape`,
      detail: zh
        ? `校验 ${producer} 的返回体包含字段：${fieldLabel}。`
        : `Verify ${producer} returns the documented fields: ${fieldLabel}.`,
    },
    {
      id: 'consumer',
      kind: 'schema',
      name: zh ? `${consumer} 消费兼容` : `${consumer} consumer compatibility`,
      detail: zh
        ? `模拟 ${producer} 的契约响应，断言 ${consumer} 能解析字段并对未知字段保持宽容。`
        : `Feed the ${producer} contract fixture into ${consumer} and assert it tolerates unknown fields.`,
    },
    {
      id: 'errors',
      kind: 'error',
      name: zh ? '错误语义映射' : 'Error semantics mapping',
      detail: zh
        ? '覆盖 4xx/5xx、超时和空响应，断言消费者不会把失败当成成功。'
        : 'Cover 4xx/5xx, timeout and empty responses; the consumer must not treat failures as success.',
    },
    {
      id: 'compat',
      kind: 'compat',
      name: zh ? '向后兼容与升级门禁' : 'Backward compatibility & upgrade gate',
      detail: zh
        ? `仅允许增量字段；破坏性变更必须提升 v${iface.version} 并先冻结契约。`
        : `Allow additive fields only; breaking changes must bump v${iface.version} and freeze the contract first.`,
    },
  ]
  if (iface.state === 'changed' || iface.state === 'conflict') {
    cases.push({
      id: 'gate',
      kind: 'security',
      name: zh ? '契约变更门禁' : 'Contract change gate',
      detail: zh
        ? `当前契约状态为 ${iface.state}，测试必须同时锁定新旧两个版本，直到双方确认。`
        : `The contract is ${iface.state}; pin both old and new versions until both sides confirm.`,
    })
  }

  const testLines = [
    `import { describe, expect, it } from 'vitest'`,
    '',
    `const CONTRACT = {`,
    `  topic: ${JSON.stringify(iface.topic)},`,
    `  version: ${iface.version},`,
    `  checksum: ${JSON.stringify(iface.contractChecksum)},`,
    `  producer: ${JSON.stringify(producer)},`,
    `  consumer: ${JSON.stringify(consumer)},`,
    `  owner: ${JSON.stringify(owner)},`,
    `}`,
    '',
    `describe(${JSON.stringify(`contract: ${iface.topic}`)}, () => {`,
    `  it('keeps the frozen contract checksum', () => {`,
    `    expect(CONTRACT.checksum.startsWith(${JSON.stringify(checksum)})).toBe(true)`,
    `  })`,
    '',
    `  it('producer returns documented fields', async () => {`,
    `    const payload = await loadProducerFixture()`,
    fields.length > 0
      ? `    for (const field of ${JSON.stringify(fields)}) expect(payload).toHaveProperty(field)`
      : `    expect(payload).toBeTypeOf('object')`,
    `  })`,
    '',
    `  it('${zh ? 'consumer tolerates additive fields' : 'consumer tolerates additive fields'}', async () => {`,
    `    const extended = { ...(await loadProducerFixture()), __future_field: true }`,
    `    await expect(consume(extended)).resolves.toBeDefined()`,
    `  })`,
    '',
    `  it('${zh ? 'consumer rejects error payloads' : 'consumer rejects error payloads'}', async () => {`,
    `    await expect(consume({ error: 'boom' })).rejects.toBeDefined()`,
    `  })`,
    `})`,
    '',
    `async function loadProducerFixture() {`,
    `  throw new Error('TODO: capture a ${producer} response fixture')`,
    `}`,
    '',
    `async function consume(payload: unknown) {`,
    `  throw new Error('TODO: call the ${consumer} adapter under test')`,
    `}`,
  ]

  const markdown = [
    `# ${zh ? '契约测试计划' : 'Contract test plan'}: ${iface.topic}`,
    '',
    `- ${zh ? '生产者' : 'Producer'}: ${producer}`,
    `- ${zh ? '消费者' : 'Consumer'}: ${consumer}`,
    `- ${zh ? '契约所有者' : 'Owner'}: ${owner}`,
    `- ${zh ? '版本' : 'Version'}: v${iface.version}`,
    `- ${zh ? '校验和' : 'Checksum'}: \`${iface.contractChecksum || '—'}\``,
    `- ${zh ? '状态' : 'State'}: ${iface.state}`,
    '',
    `## ${zh ? '测试用例' : 'Cases'}`,
    ...cases.map((testCase, index) => `${index + 1}. **${testCase.name}** — ${testCase.detail}`),
    '',
    `## ${zh ? '代码骨架' : 'Skeleton'}`,
    '',
    '```ts',
    ...testLines,
    '```',
    '',
    `> ${zh ? '计划由 Matrix Agent 本地生成，不写数据库；请补充真实 fixture 与适配器调用。' : 'Generated locally by Matrix Agent with no database write. Fill in real fixtures and adapter calls.'}`,
  ].join('\n')

  return {
    interfaceId: iface.id,
    topic: iface.topic,
    title: `${zh ? '契约测试计划' : 'Contract test plan'} · ${iface.topic}`,
    fields,
    cases,
    markdown,
  }
}
