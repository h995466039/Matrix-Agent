import type {
  AcceptanceCheckState,
  AcceptanceGateState,
  ApprovalState,
  ArtifactKind,
  AutonomyLevel,
  Capability,
  CrossReviewState,
  DependencyState,
  EventKind,
  HarnessMode,
  Locale,
  MissionStatus,
  RiskLevel,
  RunState,
  RunnerStatus,
  StepState,
  TestCaseStatus,
} from './types'

export const DEFAULT_LOCALE: Locale = 'zh'

export function pick(locale: Locale, zh: string, en: string): string {
  return locale === 'zh' ? zh : en
}

export interface OptionCopy {
  label: string
  description: string
}

export interface EmptyStateCopy {
  title: string
  description: string
}

export interface CopyDictionary {
  meta: { documentTitle: string }
  states: {
    run: Record<RunState, string>
    mission: Record<MissionStatus, string>
    dependency: Record<DependencyState, string>
    gate: Record<AcceptanceGateState, string>
    step: Record<StepState, string>
    testCase: Record<TestCaseStatus, string>
    acceptanceCheck: Record<AcceptanceCheckState, string>
    crossReview: Record<CrossReviewState, string>
    approval: Record<ApprovalState, string>
    runner: Record<RunnerStatus, string>
  }
  risks: Record<RiskLevel, string>
  eventKinds: Record<EventKind, string>
  artifactKinds: Record<ArtifactKind, string>
  capabilities: Record<Capability, string>
  harnessModes: Record<HarnessMode, OptionCopy>
  autonomyLevels: Record<AutonomyLevel, OptionCopy>
  actions: { close: string; copy: string; copied: string; download: string; viewRuns: string }
  drawer: { labels: { unifiedDiff: string } }
  artifacts: {
    previewTitle: string
    checksumLabel: string
    sizeLabel: string
    createdAtLabel: string
    sourceRunLabel: string
    summaryLabel: string
  }
  emptyStates: { artifactPreview: EmptyStateCopy }
}

export const copy: Record<Locale, CopyDictionary> = {
  zh: {
    meta: { documentTitle: 'Matrix Agent — 多项目 AI 协作工作台' },
    states: {
      run: {
        running: '运行中',
        waiting: '等待前置',
        blocked: '已阻断',
        paused: '已暂停',
        passed: '已通过',
        failed: '已失败',
        canceled: '已取消',
        queued: '排队中',
        completed: '已完成',
      },
      mission: {
        live: '推进中',
        watching: '观测中',
        blocked: '受阻',
        queued: '待启动',
        planned: '规划中',
        completed: '已完成',
        canceled: '已取消',
      },
      dependency: {
        frozen: '契约已冻结',
        active: '联调中',
        waiting: '等待上游',
        blocked: '依赖受阻',
        completed: '已完成',
      },
      gate: {
        passed: '已放行',
        blocked: '已阻断',
        pending: '待验证',
        observing: '持续观测',
      },
      step: {
        done: '已完成',
        active: '执行中',
        blocked: '已阻断',
        pending: '待执行',
        failed: '失败',
      },
      testCase: {
        passed: '通过',
        failed: '失败',
        skipped: '跳过',
      },
      acceptanceCheck: {
        passed: '已满足',
        active: '核验中',
        blocked: '未通过',
        pending: '待核验',
      },
      crossReview: {
        approved: '交叉审查通过',
        reviewing: '交叉审查中',
        pending: '待交叉审查',
        changes_requested: '需修订',
      },
      approval: {
        pending: '待审批',
        approved: '已批准',
        rejected: '已驳回',
      },
      runner: {
        online: '在线',
        degraded: '降级',
        offline: '离线',
      },
    },
    risks: {
      low: '低风险',
      medium: '中风险',
      high: '高风险',
    },
    eventKinds: {
      tool: '工具调用',
      test: '测试验证',
      commit: '检查点提交',
      signal: '控制信号',
      state: '状态变更',
      artifact: '产物生成',
      approval: '审批事件',
      probe: '能力探针',
    },
    artifactKinds: {
      patch: '代码补丁',
      'test-report': '测试报告',
      log: '运行日志',
      contract: '契约快照',
      capsule: '上下文胶囊',
      manifest: '执行清单',
      handoff: '交接包',
      design: '设计方案',
    },
    capabilities: {
      guide: '中途引导',
      pause: '暂停 / 恢复',
      cancel: '终止运行',
      evidence: '证据采集',
    },
    harnessModes: {
      'cli-stream': {
        label: 'CLI 结构化流',
        description: '通过子进程标准输出解析 JSON 结构化事件，适合高吞吐批处理与精细观测。',
      },
      'pty-supervisor': {
        label: 'PTY 托管进程',
        description: '在伪终端下托管交互式引擎，支持中途注入约束与原生终端日志录制。',
      },
      'local-api': {
        label: '本地控制 API',
        description: '通过本地回环 HTTP/RPC 通道调度，支持显式暂停、恢复与审批挂起。',
      },
    },
    autonomyLevels: {
      observe: {
        label: '只读观测',
        description: '引擎仅分析代码并产出变更建议，所有写入与提交均需人工确认。',
      },
      'approve-critical': {
        label: '关键节点审批',
        description: '允许在隔离工作区自动编辑与测试，写锁释放、契约变更及晋升需人工审批。',
      },
      'autonomous-audited': {
        label: '自治执行 + 事后审计',
        description: '在单写者策略和异构交叉审查保护下自动推进，全量证据留档供事后复核。',
      },
    },
    actions: {
      close: '关闭',
      copy: '复制内容',
      copied: '已复制',
      download: '导出文件',
      viewRuns: '查看关联节点',
    },
    drawer: {
      labels: {
        unifiedDiff: '统一差异补丁',
      },
    },
    artifacts: {
      previewTitle: '产物内容预览',
      checksumLabel: 'SHA-256 摘要',
      sizeLabel: '体积',
      createdAtLabel: '生成时间',
      sourceRunLabel: '来源节点',
      summaryLabel: '产物摘要',
    },
    emptyStates: {
      artifactPreview: {
        title: '未选择产物',
        description: '请选择需要查看的补丁、测试报告、契约快照或上下文胶囊。',
      },
    },
  },
  en: {
    meta: { documentTitle: 'Matrix Agent — Multi-project AI collaboration' },
    states: {
      run: {
        running: 'Running',
        waiting: 'Waiting',
        blocked: 'Blocked',
        paused: 'Paused',
        passed: 'Passed',
        failed: 'Failed',
        canceled: 'Canceled',
        queued: 'Queued',
        completed: 'Completed',
      },
      mission: {
        live: 'Live',
        watching: 'Watching',
        blocked: 'Blocked',
        queued: 'Queued',
        planned: 'Planned',
        completed: 'Completed',
        canceled: 'Canceled',
      },
      dependency: {
        frozen: 'Frozen',
        active: 'Active',
        waiting: 'Waiting',
        blocked: 'Blocked',
        completed: 'Completed',
      },
      gate: {
        passed: 'Passed',
        blocked: 'Blocked',
        pending: 'Pending',
        observing: 'Observing',
      },
      step: {
        done: 'Done',
        active: 'Active',
        blocked: 'Blocked',
        pending: 'Pending',
        failed: 'Failed',
      },
      testCase: {
        passed: 'Passed',
        failed: 'Failed',
        skipped: 'Skipped',
      },
      acceptanceCheck: {
        passed: 'Passed',
        active: 'Verifying',
        blocked: 'Blocked',
        pending: 'Pending',
      },
      crossReview: {
        approved: 'Approved',
        reviewing: 'Reviewing',
        pending: 'Pending review',
        changes_requested: 'Changes requested',
      },
      approval: {
        pending: 'Pending',
        approved: 'Approved',
        rejected: 'Rejected',
      },
      runner: {
        online: 'Online',
        degraded: 'Degraded',
        offline: 'Offline',
      },
    },
    risks: {
      low: 'Low risk',
      medium: 'Medium risk',
      high: 'High risk',
    },
    eventKinds: {
      tool: 'Tool',
      test: 'Test',
      commit: 'Commit',
      signal: 'Signal',
      state: 'State',
      artifact: 'Artifact',
      approval: 'Approval',
      probe: 'Probe',
    },
    artifactKinds: {
      patch: 'Patch',
      'test-report': 'Test report',
      log: 'Log',
      contract: 'Contract',
      capsule: 'Context capsule',
      manifest: 'Manifest',
      handoff: 'Handoff',
      design: 'Design',
    },
    capabilities: {
      guide: 'Guide',
      pause: 'Pause',
      cancel: 'Cancel',
      evidence: 'Evidence',
    },
    harnessModes: {
      'cli-stream': {
        label: 'CLI stream',
        description: 'Parses structured JSON events over child-process stdout for high-throughput runs.',
      },
      'pty-supervisor': {
        label: 'PTY supervisor',
        description: 'Hosts interactive harnesses in a managed pseudo-terminal with raw log capture.',
      },
      'local-api': {
        label: 'Local API',
        description: 'Communicates over loopback HTTP/RPC with explicit pause, resume, and approval hooks.',
      },
    },
    autonomyLevels: {
      observe: {
        label: 'Observe only',
        description: 'Harnesses inspect repositories and propose diffs; every write requires confirmation.',
      },
      'approve-critical': {
        label: 'Approve critical',
        description: 'Allows isolated worktree edits and tests while gating lock releases, contracts, and promotions.',
      },
      'autonomous-audited': {
        label: 'Autonomous (audited)',
        description: 'Advances automatically under one-writer locks and heterogeneous cross-review with full audit trails.',
      },
    },
    actions: {
      close: 'Close',
      copy: 'Copy',
      copied: 'Copied',
      download: 'Export',
      viewRuns: 'View runs',
    },
    drawer: {
      labels: {
        unifiedDiff: 'Unified diff',
      },
    },
    artifacts: {
      previewTitle: 'Artifact preview',
      checksumLabel: 'SHA-256 checksum',
      sizeLabel: 'Size',
      createdAtLabel: 'Created at',
      sourceRunLabel: 'Source run',
      summaryLabel: 'Summary',
    },
    emptyStates: {
      artifactPreview: {
        title: 'No artifact selected',
        description: 'Select a patch, test report, contract snapshot, or context capsule to inspect its contents.',
      },
    },
  },
}

export function getCopy(locale: Locale = DEFAULT_LOCALE): CopyDictionary {
  return copy[locale]
}
