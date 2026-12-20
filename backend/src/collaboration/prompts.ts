import type { MissionThread, MissionStep, Run, MissionDecision, OutboxDocument, StepAcceptanceCheck, MissionPlan } from '../types.js'
import type { RelayDatabase } from '../db.js'
import { listInterfaces } from './steps-store.js'
import { MissionRowLite, acceptanceChecksFromStep, acceptanceKey } from './shared.js'

// Prompt builders and acceptance evaluation. Pure: no database, no clock, no I/O.

export function buildAnalysisPrompt(
    mission: MissionRowLite,
    thread: MissionThread,
    candidates: Array<{ projectCode: string; focus: string }>,
    focus: string,
  ): string {
    const roster = candidates
      .map((candidate) => `- ${candidate.projectCode}${candidate.focus ? `: ${candidate.focus}` : ''}`)
      .join('\n')
    return [
      '## Repository analysis round',
      'Do not modify code in this turn. Read the repository and return evidence-based findings.',
      `Mission: ${mission.name}`,
      `Mission brief: ${mission.brief}`,
      `Your repository: ${thread.projectCode} (${thread.projectName}) — role: ${thread.role}`,
      focus ? `Coordinator focus: ${focus}` : '',
      '',
      'Repositories in this collaboration space:',
      roster || '- (none listed)',
      '',
      'Decide for yourself:',
      '1. Is your repository actually involved in this task?',
      '2. If yes, what scope would you implement and what would you explicitly not touch?',
      '3. Which other repositories do you need to interface with, on which topic, and what do you expect from them?',
      '4. What is the relationship between your repository and the other repositories: is one a parent/child layer, a superior/subordinate, or a build/runtime dependency?',
      '5. Which questions or risks require a human decision before implementation?',
      '',
      'Write `.relay/outbox.json` before finishing with this shape:',
      '```json',
      JSON.stringify(
        {
          schemaVersion: 1,
          status: 'completed',
          summary: 'one-paragraph analysis result',
          analysis: {
            involved: true,
            confidence: 'high | medium | low',
            summary: 'why your repository is or is not involved',
            scope: ['concrete implementation scope'],
            steps: [
              {
                title: 'one executable milestone',
                description: 'what this step delivers',
                dependsOn: ['OTHER_PROJECT_CODE'],
                acceptance: ['concrete acceptance criterion'],
                acceptanceChecks: [
                  {
                    label: 'concrete acceptance criterion',
                    kind: 'test | artifact | manual',
                    required: true,
                  },
                ],
              },
            ],
            interfaces: [
              {
                project: 'OTHER_PROJECT_CODE',
                topic: 'interface topic',
                expectation: 'what you need from that repository',
                direction: 'provides | consumes | both',
                contract: 'exact concrete interface contract (request/response shape, field names, errors) both sides must implement',
                version: 1,
              },
            ],
            relations: [
              {
                project: 'OTHER_PROJECT_CODE',
                type: 'depends_on | parent_of | child_of | reports_to | supervises | interface',
                topic: 'short relationship topic',
                detail: 'evidence from this repository that explains the relationship',
                confidence: 0.8,
              },
            ],
            questions: ['question for the coordinator or a human'],
            risks: ['risk worth tracking'],
          },
        },
        null,
        2,
      ),
      '```',
      'Relationship semantics: depends_on = this repository needs the target; parent_of = the target is a lower layer contained by this repository; child_of = this repository is a lower layer of the target; reports_to = this repository is subordinate to the target; supervises = the target is subordinate to this repository; interface = peers exchange a contract.',
      'Every cross-repository interface must include a concrete `contract` string; both sides must describe the same contract for the interface checksum to align.',
      '`acceptanceChecks` is optional: use `required: false` for advisory criteria; required checks must be reported by the work turn before the step can be auto-accepted.',
      'If your repository is not involved, set `analysis.involved` to false and explain why. Do not invent interfaces or relationships.',
    ]
      .filter((line) => line !== '')
      .join('\n')
  }

export function buildAnswerPrompt(
    mission: MissionRowLite,
    thread: MissionThread,
    question: string,
  ): string {
    return [
      '## 快速问答模式',
      `你是 ${thread.projectCode}（${thread.projectName}）的仓库智能体。`,
      '本轮只回答用户的问题。禁止读取仓库文件、运行命令、修改文件、生成实现计划或写交接包。',
      '如果这个问题必须查看代码才能准确回答，请直接说明，并建议用户转为“调研”或“开发”任务。',
      '',
      '## 任务背景',
      mission.brief,
      '',
      '## 用户问题',
      question,
      '',
      '## 输出要求',
      '用用户使用的语言直接回答，保持简短。不要输出工具调用或文件操作。',
    ].join('\n')
  }

export function evaluateStepAcceptance(
    step: MissionStep,
    run: Run,
    decision: MissionDecision,
    outbox: OutboxDocument | null,
  ): { checks: StepAcceptanceCheck[]; passed: boolean; failed: boolean; note: string } {
    const checks: StepAcceptanceCheck[] = (
      step.acceptanceChecks.length > 0
        ? step.acceptanceChecks
        : acceptanceChecksFromStep({ acceptance: step.acceptance })
    ).map((check) => ({ ...check }))
    const evidenceCheck =
      checks.find((check) => check.kind === 'evidence') ??
      (() => {
        const created: StepAcceptanceCheck = {
          label: '测试或交接证据',
          kind: 'evidence',
          required: true,
          state: 'pending',
          detail: '',
        }
        checks.push(created)
        return created
      })()
    const evidence = run.evidence
    evidenceCheck.state = decision.decision === 'accept' ? 'passed' : 'failed'
    evidenceCheck.detail = [
      `tests ${evidence.testsPassed} passed / ${evidence.testsFailed} failed`,
      `${evidence.filesTouched} files touched`,
      run.handoffArtifactId ? 'handoff attached' : '',
    ]
      .filter(Boolean)
      .join(' · ')
    for (const report of outbox?.selfCheck ?? []) {
      const label = String(report.label ?? '').trim()
      if (!label) continue
      const state: StepAcceptanceCheck['state'] =
        report.state === 'failed'
          ? 'failed'
          : report.state === 'passed'
            ? 'passed'
            : 'pending'
      const detail = String(report.detail ?? '').trim()
      const match = checks.find(
        (check) => acceptanceKey(check.label) === acceptanceKey(label),
      )
      if (match) {
        match.state = state
        if (detail) match.detail = detail
      } else {
        checks.push({
          label,
          kind: 'manual',
          required: false,
          state,
          detail,
        })
      }
    }
    const failed = checks.filter((check) => check.state === 'failed')
    const unreported = checks.filter(
      (check) =>
        check.required &&
        check.kind !== 'evidence' &&
        check.state === 'pending',
    )
    const passed =
      decision.decision === 'accept' &&
      failed.length === 0 &&
      unreported.length === 0
    const note = passed
      ? decision.reason || '证据与自检满足接受条件。'
      : failed.length > 0
        ? `${decision.reason} 未通过：${failed.map((check) => check.label).join('、')}`
        : unreported.length > 0
          ? `等待人工验收：以下验收项没有自检结果：${unreported
              .map((check) => check.label)
              .join('、')}`
          : decision.reason || '证据不足，等待人工验收。'
    return { checks, passed, failed: failed.length > 0, note }
  }

export function buildStepPrompt(
  db: RelayDatabase,

    mission: MissionRowLite,
    plan: MissionPlan,
    step: MissionStep,
    steps: MissionStep[],
  ): string {
    const interfaces = listInterfaces(db, mission.id).filter(
      (item) =>
        item.fromProjectCode.toUpperCase() === step.projectCode.toUpperCase() ||
        item.toProjectCode.toUpperCase() === step.projectCode.toUpperCase(),
    )
    const dependencies = step.dependsOn
      .map((dependency) => steps.find((candidate) => candidate.id === dependency))
      .filter((candidate): candidate is MissionStep => Boolean(candidate))
    const acceptanceLabels = step.acceptanceChecks
      .filter((check) => check.kind !== 'evidence')
      .map((check) => check.label)
    const criteria = acceptanceLabels.length ? acceptanceLabels : step.acceptance
    return [
      '## Execute one coordination step',
      `Mission: ${mission.name}`,
      `Mission brief: ${mission.brief}`,
      `Plan: v${plan.version} — ${plan.summary}`,
      `Step: ${step.title}`,
      step.description ? `Description: ${step.description}` : '',
      step.acceptanceState === 'rework' && step.acceptanceNote
        ? `Rework feedback for this step (address within the agreed scope): ${JSON.stringify(step.acceptanceNote)}`
        : '',
      criteria.length
        ? [
            'Acceptance criteria (report each result in outbox.selfCheck):',
            ...criteria.map((item) => `- ${item}`),
          ].join('\n')
        : '',
      dependencies.length
        ? ['Completed prerequisites:', ...dependencies.map((item) => `- ${item.title} (${item.projectCode})`)].join('\n')
        : '',
      interfaces.length
        ? [
            'Interfaces to keep aligned:',
            ...interfaces.map(
              (item) =>
                `- ${item.fromProjectCode} <-> ${item.toProjectCode} / ${item.topic || 'interface'} (owner: ${item.ownerProjectCode})`,
            ),
          ].join('\n')
        : '',
      'Implement only this step in your repository. Do not expand scope to other steps.',
      'A finished run is only a candidate result. Downstream repositories may not start until this step is accepted.',
      'Write `.relay/outbox.json` with status, summary and any interface/handoff updates when finished.',
      'Include `selfCheck: [{ label, state: "passed" | "failed" | "pending", detail }]` for the acceptance criteria you verified.',
    ]
      .filter((line) => line !== '')
      .join('\n')
  }
