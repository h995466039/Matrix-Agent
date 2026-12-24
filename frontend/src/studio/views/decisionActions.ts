export type ApprovalDecisionValue = 'approved' | 'rejected'

export interface DecisionChoice {
  decision?: ApprovalDecisionValue
  label: string
  tone: 'primary' | 'danger'
  busyLabel: string
  successTitle: string
}

export interface DecideActionBody {
  action: 'decide'
  kind: string
  targetId: string
  resolution: string
  decision?: ApprovalDecisionValue
  expectedConversationRevision: number
}

export interface BuildDecideActionInput {
  kind: string
  targetId: string
  resolution: string
  expectedConversationRevision: number
  decision?: ApprovalDecisionValue
}

export type BuildDecideActionResult =
  | { ok: true; body: DecideActionBody }
  | { ok: false; reason: string }

export function decisionChoices(kind: string): DecisionChoice[] {
  if (kind === 'approval') {
    return [
      {
        decision: 'approved',
        label: '批准',
        tone: 'primary',
        busyLabel: '批准中…',
        successTitle: '审批已批准',
      },
      {
        decision: 'rejected',
        label: '拒绝',
        tone: 'danger',
        busyLabel: '拒绝中…',
        successTitle: '审批已拒绝',
      },
    ]
  }
  return [
    {
      label: '提交决定',
      tone: 'primary',
      busyLabel: '提交中…',
      successTitle: '决定已提交',
    },
  ]
}

export function buildDecideAction(input: BuildDecideActionInput): BuildDecideActionResult {
  const resolution = input.resolution.trim()
  if (input.kind === 'approval') {
    if (input.decision !== 'approved' && input.decision !== 'rejected') {
      return { ok: false, reason: '审批决定必须明确选择批准或拒绝。' }
    }
    if (!resolution) {
      return { ok: false, reason: '请先填写审批说明。' }
    }
    return {
      ok: true,
      body: {
        action: 'decide',
        kind: 'approval',
        targetId: input.targetId,
        decision: input.decision,
        resolution,
        expectedConversationRevision: input.expectedConversationRevision,
      },
    }
  }
  if (!resolution) {
    return { ok: false, reason: '请先填写处理结果。' }
  }
  return {
    ok: true,
    body: {
      action: 'decide',
      kind: input.kind,
      targetId: input.targetId,
      resolution,
      expectedConversationRevision: input.expectedConversationRevision,
    },
  }
}
