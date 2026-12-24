import type { ContextRef } from '../types.js'
import type { ReworkPromptRequirement } from './rework-context.js'

export interface PublicContextItem {
  seq: number
  author: string
  body: string
  id?: string
  itemRevision?: number
  bodyHash?: string
  sourceType?: string
  sourceId?: string | null
}

export interface PromptContract {
  interfaceId: string
  topic: string
  providerCode: string
  consumerCode: string
  version: number
  checksum: string
  content: string
  role: 'provider' | 'consumer'
}

export function buildInvestigatePrompt(input: {
  conversationTitle: string
  projectCode: string
  projectName: string
  userName: string
  userBody: string
  action: 'ask' | 'investigate' | 'plan'
  contextRefs: ContextRef[]
  publicContext: PublicContextItem[]
  rebuiltContext: boolean
  attachmentNames?: string[]
  attachmentsText?: string
  mode?: 'investigate' | 'plan'
  projects?: Array<{ code: string; name: string }>
}): string {
  const planMode = input.mode === 'plan'
  const lines: string[] = [
    planMode ? '## Matrix Agent V5 · 只读调查与方案回合' : '## Matrix Agent V5 · 只读调查回合',
    `你是仓库 ${input.projectCode}（${input.projectName}）的会话成员。`,
    '本回合是只读调查：只允许读取、搜索和定位仓库内容，禁止修改文件、运行写命令或生成实现改动。',
    planMode
      ? '用户提出了修改目标。本轮只调查并给出可授权方案，不能写入代码；任何写入都必须等待用户显式授权当前计划内容摘要。'
      : '请直接使用仓库工具真实施工：读取相关源码并给出结论，回答中必须包含具体文件路径与行号（如 `src/file.ts:12`）以及基于代码的证据。',
    '不要编造未读取的文件、行号或测试结果。若信息不足，明确说明还需要查看什么。',
    '用用户使用的语言回答；回答保持聚焦，先给结论，再列证据与下一步。',
    '',
    `## 会话`,
    `标题：${input.conversationTitle}`,
    `项目：${input.projectCode} · ${input.projectName}`,
  ]
  if (input.projects && input.projects.length > 0) {
    lines.push(
      '',
      '## 会话成员仓库',
      ...input.projects.map((project) => `- ${project.code} · ${project.name}`),
      '只在方案确需时创建其他成员的步骤；不要包含会话之外的仓库。',
    )
  }
  if (input.contextRefs.length) {
    lines.push('', '## 结构化引用')
    for (const ref of input.contextRefs) {
      const parts = [
        ref.kind,
        ref.projectId ? `project=${ref.projectId}` : '',
        ref.path ? `path=${ref.path}` : '',
        ref.commit ? `commit=${ref.commit}` : '',
        ref.startLine !== undefined ? `lines=${ref.startLine}-${ref.endLine ?? ref.startLine}` : '',
        ref.patchHash ? `patchHash=${ref.patchHash}` : '',
        ref.seq !== undefined ? `seq=${ref.seq}` : '',
      ].filter(Boolean)
      lines.push(`- ${parts.join(' ')}${ref.stale ? '（已过期引用，仅供核对，不得当作当前代码）' : ''}`)
    }
  }
  if (input.attachmentsText?.trim()) {
    lines.push('', input.attachmentsText.trim())
  } else if (input.attachmentNames?.length) {
    lines.push('', '## 附件', ...input.attachmentNames.map((name) => `- ${name}`))
  }
  if (input.publicContext.length) {
    lines.push(
      '',
      input.rebuiltContext
        ? '## 上下文由 Matrix 重建'
        : '## 公开上下文',
    )
    if (input.rebuiltContext) {
      lines.push('（新的执行进程无法读取私有推理；以下只整理本会话先前的公开结论，用于延续工作。）')
    }
    for (const item of input.publicContext) {
      lines.push(`- #${item.seq} ${item.author}：${item.body.replace(/\s+/g, ' ').slice(0, 1200)}`)
    }
  }
  lines.push('', `## 用户消息（${input.userName}）`, input.userBody.trim())
  if (planMode) {
    lines.push(
      '',
      '## 方案输出要求',
      '在公开回答末尾附一个 ```json v5-plan 代码块，格式：',
      '```json',
      JSON.stringify({
        summary: '一句话方案摘要',
        steps: [
          {
            key: 'step-slug',
            projectCode: input.projectCode,
            access: 'write',
            dependsOn: [],
            title: '可执行的步骤标题',
            description: '具体修改范围与说明',
            acceptance: ['可验证的验收条件'],
          },
        ],
        contracts: [
          {
            topic: '跨仓契约主题',
            providerProjectCode: input.projectCode,
            consumerProjectCode: '另一参与仓库',
            providerStepKey: 'step-slug',
            consumerStepKey: 'consumer-step-slug',
            content: '提供方必须交付、消费方只读核对的具体接口或数据契约',
          },
        ],
      }),
      '```',
      '要求：每个步骤的 key 在方案内唯一；dependsOn 必须显式写出，引用本方案内其他步骤的 key，无依赖才写 []；缺失、未知依赖、自环或循环都会被拒绝生成方案。access 可为 write（写入实现）或 read（只读核对），省略时按 write。',
      '若需要跨仓契约，在 contracts 中写 topic、providerProjectCode、consumerProjectCode、providerStepKey、consumerStepKey 与 content。providerStepKey 必须指向提供方仓库的 write 步骤，consumerStepKey 必须指向消费方仓库的 read 步骤；两者必须不同。提供方步骤完成后契约才交付，消费方步骤必须等待匹配版本并只读核对。没有跨仓契约时省略 contracts 或写 []。',
      '只写真实需要的项目步骤；不要包含未参与会话的项目。没有显式授权前不会执行这些步骤。',
    )
  }
  lines.push(
    '',
    '## 输出要求',
    '用公开文字回答用户；不要输出内部协议 JSON、私有推理或未脱敏的日志。',
  )
  return lines.join('\n')
}

export function buildDirectAnswerPrompt(input: {
  conversationTitle: string
  userName: string
  userBody: string
  rebuiltContext: boolean
  publicContext: PublicContextItem[]
  attachmentsText?: string
}): string {
  const lines: string[] = [
    '## Matrix Agent V5 · 基础对话',
    '这是纯概念问答，不读取、不搜索、不修改任何仓库文件，也不调用仓库工具。',
    '请直接依据通用知识回答；不要编造仓库文件、行号、提交或测试结果。',
    '如果需要仓库事实才能回答，请明确说明需要用户提供代码或明确要求检查仓库。',
    '用用户使用的语言回答，先给清晰结论，再给必要解释或例子。',
    '',
    '## 会话',
    `标题：${input.conversationTitle}`,
  ]
  if (input.publicContext.length) {
    lines.push(
      '',
      input.rebuiltContext ? '## 上下文由 Matrix 重建' : '## 公开上下文',
    )
    if (input.rebuiltContext) {
      lines.push('（新的执行进程无法读取私有推理；以下只整理本会话先前的公开结论。）')
    }
    for (const item of input.publicContext) {
      lines.push(`- #${item.seq} ${item.author}：${item.body.replace(/\s+/g, ' ').slice(0, 1200)}`)
    }
  }
  if (input.attachmentsText?.trim()) {
    lines.push('', input.attachmentsText.trim())
  }
  lines.push(
    '',
    `## 用户消息（${input.userName}）`,
    input.userBody.trim(),
    '',
    '## 输出要求',
    '只输出公开回答；不要输出内部协议 JSON、私有推理或未脱敏日志。',
  )
  return lines.join('\n')
}

export function buildPlanExecutionPrompt(input: {
  conversationTitle: string
  projectCode: string
  projectName: string
  planVersion: number
  planSummary: string
  stepTitle: string
  stepDescription: string
  acceptance: string[]
  access?: 'read' | 'write'
  userGoal: string
  sourceInputBody?: string
  rework?: ReworkPromptRequirement | null
  rebuiltContext: boolean
  publicContext: PublicContextItem[]
  contextRefs?: ContextRef[]
  contracts?: PromptContract[]
  attachmentsText?: string
}): string {
  const readOnly = input.access === 'read'
  const contracts = input.contracts ?? []
  const lines: string[] = [
    readOnly ? '## Matrix Agent V5 · 已授权只读核对步骤' : '## Matrix Agent V5 · 已授权执行步骤',
    `你是仓库 ${input.projectCode}（${input.projectName}）的会话成员。`,
    readOnly
      ? '用户已经显式授权当前计划的内容摘要。本步骤仅做只读核对：只能读取文件与运行只读检查，禁止修改文件或执行写命令。'
      : '用户已经显式授权当前计划的内容摘要。你可以在当前隔离工作树内修改文件并运行测试，但不得超出本步骤范围。',
    `当前计划：v${input.planVersion} · ${input.planSummary}`,
    `本步骤：${input.stepTitle}`,
    input.stepDescription ? `步骤说明：${input.stepDescription}` : '',
    input.acceptance.length ? `验收条件：\n${input.acceptance.map((item) => `- ${item}`).join('\n')}` : '',
    input.userGoal.trim() ? `用户目标：${input.userGoal.trim()}` : '',
    input.sourceInputBody?.trim() && input.sourceInputBody.trim() !== input.userGoal.trim()
      ? `授权来源消息：${input.sourceInputBody.trim().slice(0, 2000)}`
      : '',
    ...(input.rework
      ? [
          '',
          '## 本次返工要求（仅限本步骤）',
          `返工决定：${input.rework.decisionId} · 被返工交付：v${input.rework.deliveryRevision}（${input.rework.deliveryRevisionId}）`,
          `用户返工原因：${input.rework.reason}`,
          readOnly
            ? '必须在本只读步骤内核对并回应上述返工要求；不得修改文件或超出当前方案与本步骤已授权范围。'
            : '必须在本步骤内落实上述返工要求并提交新的可验证变更；不得超出当前方案与本步骤已授权范围，不得修改其他项目或步骤。',
        ]
      : []),
    '',
    readOnly ? '## 核对要求' : '## 执行要求',
    readOnly
      ? '1. 读取与核对目标相关的文件，给出可追溯的文件路径、行号或提交证据。'
      : '1. 先读取相关文件，再做必要的最小修改；所有改动只留在当前隔离工作树。',
    readOnly
      ? '2. 如确有必要，只运行不会写入的检查或测试；不要修改或提交任何文件。'
      : '2. 运行与改动相关的测试或检查；不要伪造测试结果。',
    readOnly
      ? '3. 最后用公开文字总结核对结论、证据与仍存在的风险。'
      : '3. 最后用公开文字总结修改的文件、验证命令与结果、仍存在的风险。',
    readOnly
      ? ''
      : '4. 本次是用户已显式授权的执行回合；此前调查或方案阶段的只读、不得修改等限制不适用于本步骤。',
    readOnly
      ? '4. 不要输出私有推理、内部协议 JSON 或未脱敏日志。'
      : '5. 不要输出私有推理、内部协议 JSON 或未脱敏日志。',
  ].filter((line) => line !== '')
  if (input.contextRefs?.length) {
    lines.push('', '## 结构化引用')
    for (const ref of input.contextRefs) {
      const parts = [
        ref.kind,
        ref.projectId ? `project=${ref.projectId}` : '',
        ref.path ? `path=${ref.path}` : '',
        ref.commit ? `commit=${ref.commit}` : '',
        ref.startLine !== undefined ? `lines=${ref.startLine}-${ref.endLine ?? ref.startLine}` : '',
        ref.patchHash ? `patchHash=${ref.patchHash}` : '',
        ref.seq !== undefined ? `seq=${ref.seq}` : '',
      ].filter(Boolean)
      lines.push(`- ${parts.join(' ')}${ref.stale ? '（已过期引用，仅供核对，不得当作当前代码）' : ''}`)
    }
  }
  if (contracts.length) {
    lines.push(
      '',
      '## 跨仓契约',
      '以下契约已冻结在当前授权摘要中。必须原样复制 interfaceId、version、checksum；证据必须来自实际修改、测试或读取核对，不能留空或编造。',
    )
    contracts.forEach((contract, index) => {
      lines.push(
        '',
        `### 契约 ${index + 1}（role=${contract.role}）`,
        `- interfaceId: ${contract.interfaceId}`,
        `- topic: ${contract.topic}`,
        `- provider: ${contract.providerCode}`,
        `- consumer: ${contract.consumerCode}`,
        `- version: ${contract.version}`,
        `- checksum: ${contract.checksum}`,
        '- content:',
        contract.content,
      )
    })
    const providerContracts = contracts.filter((contract) => contract.role === 'provider')
    const consumerContracts = contracts.filter((contract) => contract.role === 'consumer')
    if (providerContracts.length) {
      lines.push(
        '',
        '## 契约交付报告',
        '请在公开回答末尾附一个 ```json v5-contract-delivery 代码块；每项契约都要有非空 evidence，result 固定为 delivered：',
        '```json',
        JSON.stringify({
          contracts: providerContracts.map((contract) => ({
            interfaceId: contract.interfaceId,
            version: contract.version,
            checksum: contract.checksum,
            result: 'delivered',
            evidence: '列出实际修改的文件、测试命令与结果',
          })),
        }),
        '```',
      )
    }
    if (consumerContracts.length) {
      lines.push(
        '',
        '## 契约核对报告',
        '请在公开回答末尾附一个 ```json v5-contract-verification 代码块；每项契约都要有非空 evidence，result 为 passed 或 failed：',
        '```json',
        JSON.stringify({
          contracts: consumerContracts.map((contract) => ({
            interfaceId: contract.interfaceId,
            version: contract.version,
            checksum: contract.checksum,
            result: 'passed',
            evidence: '列出实际读取的文件路径、行号与核对结论',
          })),
        }),
        '```',
        '本步骤只读：报告只能写在公开回答文本中，禁止写文件或 `.relay/outbox.json`。',
      )
    }
  }
  if (input.attachmentsText?.trim()) {
    lines.push('', input.attachmentsText.trim())
  }
  if (input.publicContext.length) {
    lines.push(
      '',
      input.rebuiltContext ? '## 上下文由 Matrix 重建' : '## 公开上下文',
      ...input.publicContext.map((item) => `- #${item.seq} ${item.author}：${item.body.replace(/\s+/g, ' ').slice(0, 800)}`),
    )
  }
  return lines.join('\n')
}
