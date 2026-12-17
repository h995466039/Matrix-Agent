import type {
  Mission,
  MissionAction,
  MissionMessage,
  MissionPlan,
  MissionThread,
  Run,
} from './types.js'

/**
 * The coordinator's next actions for a mission. This is deliberately a small,
 * deterministic rule set: the UI renders these actions instead of inventing
 * phase-specific buttons, and every action explains why it is offered.
 */
export function buildMissionActions(input: {
  mission: Mission
  threads: MissionThread[]
  turns: Run[]
  messages: MissionMessage[]
  plan?: MissionPlan
  pendingDeliveryRevision?: string
  deliveryBlocked?: 'stale' | 'joint' | 'running'
}): MissionAction[] {
  const { mission, threads, turns, messages, plan, pendingDeliveryRevision } = input
  if (mission.phase === 'canceled' || mission.status === 'canceled') return []
  const actions: MissionAction[] = []
  const answerRuns = turns.filter((turn) => turn.turnKind === 'answer')
  const activeAnswers = answerRuns.filter((run) =>
    ['queued', 'running', 'waiting', 'paused'].includes(run.state),
  )
  const completedAnswers = answerRuns.filter((run) => run.state === 'completed')

  if (mission.intent === 'ask') {
    if (activeAnswers.length > 0) {
      actions.push({
        id: 'ask-wait',
        kind: 'wait',
        label: `正在收齐回复（${completedAnswers.length}/${answerRuns.length}）`,
        labelEn: `Collecting replies (${completedAnswers.length}/${answerRuns.length})`,
        tone: 'ghost',
        enabled: false,
        reason: '轻量问答回合仍在执行，不会扫描代码或生成 Diff。',
        reasonEn: 'Quick answer turns are still running; no code scan or diff is created.',
        source: 'coordinator',
      })
      if (completedAnswers.length > 0) {
        actions.push({
          id: 'ask-open-messages',
          kind: 'open_messages',
          label: '查看已回复',
          labelEn: 'View replies',
          tone: 'secondary',
          enabled: true,
          reason: '已有仓库返回回答，可以先查看。',
          reasonEn: 'Some repositories have already replied.',
          source: 'coordinator',
        })
      }
      return actions
    }

    actions.push({
      id: 'ask-open-messages',
      kind: 'open_messages',
      label: '收齐回复',
      labelEn: 'View replies',
      tone: 'primary',
      enabled: true,
      reason: '问答回合已结束，可以查看每个仓库的回答。',
      reasonEn: 'The answer round is complete; review each repository reply.',
      source: 'coordinator',
    })
    actions.push({
      id: 'ask-start-research',
      kind: 'start_research',
      label: '转为调研',
      labelEn: 'Turn into research',
      tone: 'secondary',
      enabled: true,
      reason: '如果回答需要代码证据，可以升级为只读调研。',
      reasonEn: 'If the answer needs code evidence, upgrade to a read-only research round.',
      source: 'coordinator',
    })
    actions.push({
      id: 'ask-new-task',
      kind: 'new_task',
      label: '新任务',
      labelEn: 'New task',
      tone: 'ghost',
      enabled: true,
      reason: '结束当前问答，开始新的需求。',
      reasonEn: 'Finish this question and start a new task.',
      source: 'coordinator',
    })
    return actions
  }

  const finished = mission.phase === 'completed' || mission.status === 'completed'
  const canStartPlan = mission.intent === 'build' && !finished && !mission.dispatchHold && mission.activeRuns === 0 &&
    (mission.phase === 'planned' || mission.phase === 'aligning')
  const repositories = mission.analysis.plan?.participants?.join('、')
  const planReason = repositories
    ? `确认后，系统将按步骤依赖向 ${repositories} 派发执行任务。`
    : '确认后，系统将按步骤依赖向参与仓库派发执行任务。'
  if (canStartPlan && plan && plan.state !== 'aligned' && plan.state !== 'superseded') {
    actions.push({
      id: 'approve-plan',
      kind: 'approve_plan',
      label: '确认计划并开始执行',
      labelEn: 'Confirm plan and start',
      tone: 'primary',
      enabled: true,
      reason: planReason,
      reasonEn: 'The coordinator has a plan; work starts only after approval.',
      source: 'coordinator',
    })
    actions.push({
      id: 'plan-open-messages',
      kind: 'open_messages',
      label: '先看沟通记录',
      labelEn: 'Review messages',
      tone: 'secondary',
      enabled: messages.length > 0,
      reason: '确认前可以先核对仓库的疑问和交接说明。',
      reasonEn: 'Check repository questions and handoffs before approving.',
      source: 'coordinator',
    })
    return actions
  }

  if (finished) {
    if (pendingDeliveryRevision) {
      const blocked = input.deliveryBlocked
      const reason = blocked === 'stale' ? ['证据已变化，请退回或重新验证。', 'Evidence changed. Rework or revalidate before signing.']
        : blocked === 'joint' ? ['需本轮跨仓联调通过后才能签收。', 'A passing joint test for this revision is required.']
        : blocked === 'running' ? ['联调正在执行，完成后请重新核对证据。', 'Joint tests in progress. Review the results before signing.']
        : ['确认本轮整体交付，不会自动合并分支。', 'Confirm this delivery without merging any branches.']
      actions.push({
        id: `accept-delivery-${pendingDeliveryRevision}`,
        kind: 'accept_delivery',
        label: '接受交付',
        labelEn: 'Accept delivery',
        tone: 'primary',
        enabled: !blocked,
        reason: reason[0]!,
        reasonEn: reason[1]!,
        source: 'coordinator',
      }, {
        id: `rework-delivery-${pendingDeliveryRevision}`,
        kind: 'rework_delivery',
        label: '退回返工',
        labelEn: 'Request rework',
        tone: 'danger',
        enabled: true,
        reason: '选择一个已验收步骤并填写原因。该步骤将重新执行，依赖它的步骤需重新验收。',
        reasonEn: 'Choose an accepted step and explain why. It will run again and its dependents will need review.',
        source: 'coordinator',
      })
    }
    actions.push({
      id: 'done-open-messages',
      kind: 'open_messages',
      label: '查看沟通记录',
      labelEn: 'View messages',
      tone: 'secondary',
      enabled: messages.length > 0,
      reason: '任务已结束，可以回看完整沟通记录。',
      reasonEn: 'The task is complete; review the full conversation.',
      source: 'coordinator',
    })
    actions.push({
      id: 'done-export',
      kind: 'export_brief',
      label: '导出交付简报',
      labelEn: 'Export brief',
      tone: 'secondary',
      enabled: true,
      reason: '把结论、分支和证据整理成 Markdown。',
      reasonEn: 'Export conclusions, branches and evidence as Markdown.',
      source: 'coordinator',
    })
    actions.push({
      id: 'done-replay',
      kind: 'replay',
      label: '回放协作',
      labelEn: 'Replay',
      tone: 'ghost',
      enabled: turns.length > 0,
      reason: '按时间轴回看仓库之间的消息和交接。',
      reasonEn: 'Replay messages and handoffs along the timeline.',
      source: 'coordinator',
    })
    actions.push({
      id: 'done-new-task',
      kind: 'new_task',
      label: '新任务',
      labelEn: 'New task',
      tone: 'ghost',
      enabled: true,
      reason: '开始下一项需求。',
      reasonEn: 'Start the next request.',
      source: 'coordinator',
    })
    return actions
  }

  if (canStartPlan && plan?.state === 'aligned') {
    actions.push({
      id: 'start-implementation',
      kind: 'start_implementation',
      label: '确认计划并开始执行',
      labelEn: 'Confirm plan and start',
      tone: 'primary',
      enabled: true,
      reason: planReason,
      reasonEn: 'Confirm to dispatch repository work in dependency order.',
      source: 'coordinator',
    })
  }

  if (mission.phase === 'draft' && mission.analysis.state !== 'running' && mission.analysis.state !== 'planning') {
    actions.push({
      id: 'start-analysis',
      kind: 'start_analysis',
      label: '开始分析需求',
      labelEn: 'Start analysis',
      tone: 'primary',
      enabled: true,
      reason: '还没有仓库分析，先确认参与范围和接口。',
      reasonEn: 'No repository analysis yet; confirm scope and interfaces first.',
      source: 'coordinator',
    })
  }

  if (messages.length > 0) {
    actions.push({
      id: 'open-messages',
      kind: 'open_messages',
      label: '沟通记录',
      labelEn: 'Messages',
      tone: 'ghost',
      enabled: true,
      reason: '查看仓库之间的最新消息。',
      reasonEn: 'Review the latest repository messages.',
      source: 'coordinator',
    })
  }

  const activeThreads = threads.filter((thread) => thread.state === 'active')
  if (activeThreads.length > 0) {
    actions.push({
      id: 'wait-active',
      kind: 'wait',
      label: `等待 ${activeThreads.length} 个仓库执行`,
      labelEn: `Waiting for ${activeThreads.length} repos`,
      tone: 'ghost',
      enabled: false,
      reason: '协调员会继续汇总，执行完成后出现下一步动作。',
      reasonEn: 'The coordinator keeps collecting; next actions appear when work finishes.',
      source: 'coordinator',
    })
  }

  return actions.slice(0, 5)
}
