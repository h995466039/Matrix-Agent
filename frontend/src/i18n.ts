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
  HarnessCapabilities,
  HarnessMode,
  Locale,
  MissionStatus,
  RiskLevel,
  Route,
  RunState,
  RunnerStatus,
  StepState,
  TestCaseStatus,
} from './types'

export const DEFAULT_LOCALE: Locale = 'zh'

export function pick(locale: Locale, zh: string, en: string): string {
  return locale === 'zh' ? zh : en
}

export interface PageHeaderCopy {
  kicker: string
  title: string
  subtitle: string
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
  meta: {
    appName: string
    appSubtitle: string
    documentTitle: string
    demoBanner: string
    demoTag: string
    localeLabel: string
    switchLocaleAria: string
    localeOptionZh: string
    localeOptionEn: string
  }
  nav: {
    primaryAria: string
    workspaceAria: string
    openNavAria: string
    closeNavAria: string
    breadcrumbAria: string
    groups: {
      operations: string
      governance: string
      platform: string
    }
    primaryGroups: {
      workspace: string
      decisions: string
      platform: string
    }
    routes: Record<Route, string>
    routeShort: Record<Route, string>
    runnerHealthTitle: string
    operatorOnline: string
    operatorLabel: string
    pendingApprovalsLabel: string
    commandTrigger: string
    commandTriggerAria: string
    serviceNominal: string
    serviceNominalAria: string
  }
  pages: Record<Route, PageHeaderCopy>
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
  harnessCapabilityLabels: Record<keyof HarnessCapabilities, string>
  phases: {
    verifyingTests: string
    awaitingApproval: string
    observingTraces: string
    waitingOnContract: string
    reviewingDiff: string
    pausedByOperator: string
    evidenceAccepted: string
    failedRecovery: string
    queued: string
    reassigned: string
  }
  actions: {
    newMission: string
    guide: string
    sendGuidance: string
    pause: string
    resume: string
    cancel: string
    confirmCancel: string
    keepRunning: string
    retry: string
    reassign: string
    acceptEvidence: string
    approve: string
    reject: string
    inspect: string
    openDrawer: string
    close: string
    resetFilters: string
    clearSearch: string
    copy: string
    copied: string
    download: string
    probeAll: string
    probeOne: string
    saveConfig: string
    resetConfig: string
    viewArtifacts: string
    viewRuns: string
    viewDiff: string
    viewLogs: string
    exportCapsule: string
  }
  tooltips: {
    guideSupported: string
    guideUnsupported: string
    pauseUnsupported: string
    cancelSupported: string
    cancelUnsupported: string
    retryUnsupported: string
    reassignUnsupported: string
    acceptUnsupported: string
    probeHarness: string
    oneWriterPolicy: string
    crossReviewPolicy: string
    contextCapsulePolicy: string
  }
  drawer: {
    closeAria: string
    sectionsAria: string
    tabs: {
      overview: string
      steps: string
      results: string
      activity: string
      evidence: string
      controls: string
    }
    labels: {
      mission: string
      project: string
      harness: string
      branch: string
      worktree: string
      startedAt: string
      elapsed: string
      stepProgress: string
      stepsCompleted: string
      activeStep: string
      toolCalls: string
      duration: string
      summary: string
      contractImpact: string
      crossReview: string
      reviewer: string
      updatedAt: string
      acceptanceChecks: string
      testSuite: string
      unifiedDiff: string
      rawLogs: string
      commit: string
      artifacts: string
      diffFiles: string
      capabilities: string
      blockedReason: string
      filesTouched: string
      testsPassed: string
      testsFailed: string
      testsSkipped: string
      noDrift: string
    }
    controls: {
      guideTitle: string
      guidePlaceholder: string
      guideHint: string
      pauseTitle: string
      pauseHint: string
      retryTitle: string
      retryHint: string
      reassignTitle: string
      reassignHint: string
      acceptTitle: string
      acceptHint: string
      cancelTitle: string
      cancelConfirmTitle: string
      cancelConfirmBody: string
    }
  }
  dialogs: {
    newMission: {
      title: string
      closeAria: string
      nameLabel: string
      namePlaceholder: string
      ownerLabel: string
      ownerPlaceholder: string
      projectsLabel: string
      briefLabel: string
      briefPlaceholder: string
      submit: string
      cancel: string
      validationMissingName: string
      validationMissingProject: string
    }
    commandPalette: {
      title: string
      closeAria: string
      searchPlaceholder: string
      commandsAria: string
      groups: {
        navigation: string
        actions: string
        runs: string
      }
      noResults: string
      shortcutHint: string
    }
  }
  overview: {
    railMapTitle: string
    livePanelTitle: string
    tickerTitle: string
    activeMissions: string
    runningNodes: string
    pendingApprovals: string
    writerLocks: string
    harnessesInMission: string
    stepProgressSummary: string
    evidenceFirstNote: string
    guidePlaceholder: string
    allStepsDone: string
    pendingStart: string
  }
  missions: {
    dependenciesTitle: string
    gatesTitle: string
    runsTitle: string
    briefTitle: string
    projectsTitle: string
    ownerLabel: string
    updatedLabel: string
    activeRunsLabel: string
    blockedItemsLabel: string
  }
  runs: {
    searchPlaceholder: string
    filterHarness: string
    allHarnesses: string
    filterState: string
    allStates: string
    filterMission: string
    allMissions: string
    columns: {
      run: string
      project: string
      task: string
      harness: string
      progress: string
      state: string
      elapsed: string
      lastEvent: string
    }
  }
  artifacts: {
    searchPlaceholder: string
    filterKind: string
    allKinds: string
    filterProject: string
    allProjects: string
    filterRun: string
    allRuns: string
    previewTitle: string
    metadataTitle: string
    checksumLabel: string
    sizeLabel: string
    createdAtLabel: string
    sourceRunLabel: string
    summaryLabel: string
    totalCountLabel: string
  }
  approvals: {
    pendingTab: string
    resolvedTab: string
    allTab: string
    requestedBy: string
    requestedAt: string
    riskLevel: string
    requestedAction: string
    rationale: string
    evidenceTitle: string
    linkedRun: string
  }
  projects: {
    repositoryPath: string
    activeBranch: string
    worktreeRoot: string
    writerLock: string
    writerLockFree: string
    allowedHarnesses: string
    autoCrossReview: string
    enabled: string
    disabled: string
    policy: string
    lastCommit: string
    lastActivity: string
    activeRuns: string
  }
  settings: {
    sections: {
      harnesses: {
        title: string
        subtitle: string
        enabledLabel: string
        modeLabel: string
        endpointLabel: string
        defaultModelLabel: string
        maxConcurrencyLabel: string
        stallTimeoutLabel: string
        heartbeatLabel: string
        capabilitiesLabel: string
        statusLabel: string
        latencyLabel: string
        queueLabel: string
        lastProbeLabel: string
        notesLabel: string
      }
      autonomy: {
        title: string
        subtitle: string
        levelLabel: string
        oneWriterLabel: string
        oneWriterDesc: string
        crossReviewLabel: string
        crossReviewDesc: string
        contextCapsuleLabel: string
        contextCapsuleDesc: string
      }
      workspace: {
        title: string
        subtitle: string
        worktreeRootLabel: string
        worktreeRootHint: string
        branchTemplateLabel: string
        branchTemplateHint: string
      }
      approvals: {
        title: string
        subtitle: string
        lockReleaseLabel: string
        lockReleaseDesc: string
        contractChangeLabel: string
        contractChangeDesc: string
        stagePromoteLabel: string
        stagePromoteDesc: string
        externalPushLabel: string
        externalPushDesc: string
      }
      preferences: {
        title: string
        subtitle: string
        languageLabel: string
        languageDesc: string
        liveSimulationLabel: string
        liveSimulationDesc: string
        densityLabel: string
        densityComfortable: string
        densityCompact: string
        motionLabel: string
        motionFull: string
        motionReduced: string
      }
    }
    savedToast: string
    resetToast: string
    probeToast: string
  }
  emptyStates: {
    runs: EmptyStateCopy
    artifacts: EmptyStateCopy
    artifactPreview: EmptyStateCopy
    approvals: EmptyStateCopy
    missions: EmptyStateCopy
    diffFiles: EmptyStateCopy
    testCases: EmptyStateCopy
    rawLogs: EmptyStateCopy
    events: EmptyStateCopy
    search: EmptyStateCopy
  }
}

export const copy: Record<Locale, CopyDictionary> = {
  zh: {
    meta: {
      appName: 'RELAY',
      appSubtitle: '多智能体任务控制平面',
      documentTitle: 'RELAY — 多智能体任务控制平面',
      demoBanner: '本机后端实时数据 · 控制平面已连接',
      demoTag: '实时数据',
      localeLabel: '界面语言',
      switchLocaleAria: '切换界面语言',
      localeOptionZh: '中文',
      localeOptionEn: 'EN',
    },
    nav: {
      primaryAria: '主导航',
      workspaceAria: '工作区导航',
      openNavAria: '展开导航栏',
      closeNavAria: '收起导航栏',
      breadcrumbAria: '当前位置',
      groups: {
        operations: '运行调度',
        governance: '证据与治理',
        platform: '平台配置',
      },
      primaryGroups: {
        workspace: '任务工作台',
        decisions: '待办中心',
        platform: '项目与引擎',
      },
      routes: {
        overview: '指挥台',
        agents: '公共智能体',
        spaces: '协作空间',
        missions: '空间任务',
        collaboration: '协作房间',
        runs: '运行节点',
        artifacts: '产物中心',
        approvals: '人工审批',
        inbox: '待确认收件箱',
        projects: '项目仓库',
        settings: '系统配置',
      },
      routeShort: {
        overview: '指挥台',
        agents: '智能体',
        spaces: '空间',
        missions: '任务',
        collaboration: '协作',
        runs: '节点',
        artifacts: '产物',
        approvals: '审批',
        inbox: '收件箱',
        projects: '仓库',
        settings: '配置',
      },
      runnerHealthTitle: '执行引擎健康度',
      operatorOnline: '值守工程师在线',
      operatorLabel: '人工监督已启用',
      pendingApprovalsLabel: '项待审批',
      commandTrigger: '搜索或跳转…',
      commandTriggerAria: '打开命令面板',
      serviceNominal: '控制平面正常',
      serviceNominalAria: '控制平面服务状态正常',
    },
    pages: {
      overview: {
        kicker: '多智能体指挥',
        title: '指挥台',
        subtitle: '多 Agent 看板、实时态势、跨仓拓扑与人工待办集中在一个工作面。',
      },
      agents: {
        kicker: '共享能力池',
        title: '公共智能体',
        subtitle: '仓库智能体按需拉起的专项能力；每次调用上下文隔离，可同时服务多个仓库。',
      },
      spaces: {
        kicker: '协作的第一层',
        title: '协作空间',
        subtitle: '先固定一组需要协作的仓库，再在空间内创建任务；任务分发给各仓库自己的智能体执行。',
      },
      missions: {
        kicker: '空间内的任务',
        title: '空间任务',
        subtitle: '任务只在所属空间内创建和分发；仓库关系由分析回合识别后进入任务 DAG。',
      },
      collaboration: {
        kicker: '协作核心',
        title: '协作房间',
        subtitle: '按仓库维护线程、依赖边、handoff 与人工升级裁决。',
      },
      inbox: {
        kicker: '人工裁决',
        title: '待确认收件箱',
        subtitle: '集中处理跨仓协作升级、冲突与轮次预算请求。',
      },
      runs: {
        kicker: '执行实例',
        title: '运行节点',
        subtitle: '追踪各隔离工作区内的步骤进度、异构交叉审查与实时证据。',
      },
      artifacts: {
        kicker: '可审计交付',
        title: '产物中心',
        subtitle: '集中检索并审阅代码补丁、测试报告、契约快照、上下文胶囊与原始日志。',
      },
      approvals: {
        kicker: '风险闸口',
        title: '人工审批',
        subtitle: '审批单写者互斥锁释放、契约晋升与高风险变更操作。',
      },
      projects: {
        kicker: '纳管代码库',
        title: '项目仓库',
        subtitle: '查看仓库写锁归属、隔离工作区根目录、允许引擎与自动交叉审查策略。',
      },
      settings: {
        kicker: '治理与路由',
        title: '系统配置',
        subtitle: '配置执行引擎路由与能力探针、自治策略、工作区模板、审批触发器及界面偏好。',
      },
    },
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
    harnessCapabilityLabels: {
      structuredEvents: '结构化事件流',
      midRunInput: '运行中注入引导',
      pause: '支持暂停',
      resume: '支持恢复',
      approval: '审批挂起',
      usage: '耗时与用量遥测',
    },
    phases: {
      verifyingTests: '测试矩阵验证中',
      awaitingApproval: '等待人工审批',
      observingTraces: '回放链路观测中',
      waitingOnContract: '等待契约冻结',
      reviewingDiff: '差异审查中',
      pausedByOperator: '人工暂停挂起',
      evidenceAccepted: '证据已验收',
      failedRecovery: '恢复断言失败',
      queued: '排队等待写锁',
      reassigned: '已切换执行引擎',
    },
    actions: {
      newMission: '新建空间任务',
      guide: '发送引导',
      sendGuidance: '注入运行约束',
      pause: '暂停运行',
      resume: '恢复运行',
      cancel: '终止运行',
      confirmCancel: '确认终止',
      keepRunning: '保持运行',
      retry: '重试运行',
      reassign: '切换执行引擎',
      acceptEvidence: '验收证据',
      approve: '批准放行',
      reject: '驳回请求',
      inspect: '查看详情',
      openDrawer: '打开节点抽屉',
      close: '关闭',
      resetFilters: '重置筛选',
      clearSearch: '清空搜索',
      copy: '复制内容',
      copied: '已复制',
      download: '导出文件',
      probeAll: '全量能力探针',
      probeOne: '执行探针',
      saveConfig: '保存配置',
      resetConfig: '恢复默认配置',
      viewArtifacts: '查看关联产物',
      viewRuns: '查看关联节点',
      viewDiff: '查看差异补丁',
      viewLogs: '查看原始日志',
      exportCapsule: '导出上下文胶囊',
    },
    tooltips: {
      guideSupported: '向当前运行节点注入新的约束或验收提示',
      guideUnsupported: '当前状态或执行引擎不支持中途引导',
      pauseUnsupported: '当前运行状态或引擎能力不支持暂停与恢复',
      cancelSupported: '终止当前运行并保留已有检查点与日志',
      cancelUnsupported: '终态运行不可再次终止',
      retryUnsupported: '仅已阻断、已失败或已取消的节点支持重试',
      reassignUnsupported: '活跃运行中不可直接切换引擎，请先暂停或待其停止',
      acceptUnsupported: '请先解决失败用例或阻断审批后再执行验收',
      probeHarness: '向执行引擎发送健康检查与能力探针',
      oneWriterPolicy: '同一仓库同一时刻仅允许一个运行节点持有写入互斥锁',
      crossReviewPolicy: '变更提交前强制由不同于执行方的异构引擎完成交叉审查',
      contextCapsulePolicy: '检查点冻结或切换引擎时自动打包结构化上下文胶囊',
    },
    drawer: {
      closeAria: '关闭运行节点详情抽屉',
      sectionsAria: '运行节点详情分区',
      tabs: {
        overview: '概览',
        steps: '步骤进度',
        results: '执行结果',
        activity: '事件时间线',
        evidence: '差异与产物',
        controls: '人工干预',
      },
      labels: {
        mission: '所属任务',
        project: '目标仓库',
        harness: '执行引擎',
        branch: '工作分支',
        worktree: '隔离工作区',
        startedAt: '启动时间',
        elapsed: '已运行耗时',
        stepProgress: '节点步骤',
        stepsCompleted: '已完成步骤',
        activeStep: '当前聚焦步骤',
        toolCalls: '工具调用',
        duration: '步骤耗时',
        summary: '执行摘要',
        contractImpact: '契约影响评估',
        crossReview: '异构交叉审查',
        reviewer: '审查引擎',
        updatedAt: '更新时间',
        acceptanceChecks: '验收核验清单',
        testSuite: '测试用例结果',
        unifiedDiff: '统一差异补丁',
        rawLogs: '原始 PTY 日志',
        commit: '最近检查点提交',
        artifacts: '产出物列表',
        diffFiles: '变更文件清单',
        capabilities: '引擎支持能力',
        blockedReason: '阻断原因',
        filesTouched: '涉及文件',
        testsPassed: '测试通过',
        testsFailed: '测试失败',
        testsSkipped: '测试跳过',
        noDrift: '无契约漂移',
      },
      controls: {
        guideTitle: '中途引导',
        guidePlaceholder: '输入约束条件、纠偏方向或补充证据要求…',
        guideHint: '引导消息将写入结构化事件流并由控制平面透传至引擎。',
        pauseTitle: '暂停与恢复',
        pauseHint: '在当前检查点安全挂起或继续该节点的执行。',
        retryTitle: '重试节点',
        retryHint: '保留历史失败记录，在隔离工作区内重新发起执行。',
        reassignTitle: '切换执行引擎',
        reassignHint: '携带上下文胶囊将节点移交至仓库允许列表中的其他引擎。',
        acceptTitle: '验收执行证据',
        acceptHint: '确认测试结果、交叉审查与契约影响后将节点标记为已验收。',
        cancelTitle: '终止运行',
        cancelConfirmTitle: '确认终止该运行节点？',
        cancelConfirmBody: '终止后将立即停止当前进程并释放写锁，已有日志与补丁产物会保留在产物中心。',
      },
    },
    dialogs: {
      newMission: {
        title: '新建协作任务',
        closeAria: '关闭新建协作任务弹窗',
        nameLabel: '任务名称',
        namePlaceholder: '例如：结账链路延迟护栏治理',
        ownerLabel: '任务负责人',
        ownerPlaceholder: '例如：林若云',
        projectsLabel: '涉及项目仓库',
        briefLabel: '目标与验收说明',
        briefPlaceholder: '说明预期结果、契约冻结边界以及需要产出的验收证据…',
        submit: '创建并加入调度',
        cancel: '取消',
        validationMissingName: '请填写协作任务名称。',
        validationMissingProject: '请至少选择一个目标项目仓库。',
      },
      commandPalette: {
        title: '快速搜索与跳转',
        closeAria: '关闭命令面板',
        searchPlaceholder: '搜索页面、操作指令或运行节点…',
        commandsAria: '可用命令列表',
        groups: {
          navigation: '页面导航',
          actions: '快捷操作',
          runs: '运行节点',
        },
        noResults: '未找到匹配的命令或运行节点。',
        shortcutHint: '使用 ↑↓ 选择，回车执行，ESC 关闭',
      },
    },
    overview: {
      railMapTitle: '跨仓协作轨道图',
      livePanelTitle: '实时链路遥测',
      tickerTitle: '控制平面事件播报',
      activeMissions: '活跃协作任务',
      runningNodes: '运行中节点',
      pendingApprovals: '待处理审批',
      writerLocks: '已占用写锁',
      harnessesInMission: '任务内参与引擎',
      stepProgressSummary: '节点步骤进度',
      evidenceFirstNote: '进度以已验证步骤、测试结果与检查点提交为准，不采用模型自报百分比。',
      guidePlaceholder: '为当前运行节点补充约束、纠偏指令或证据请求…',
      allStepsDone: '全部步骤已完成',
      pendingStart: '等待写锁与前置条件',
    },
    missions: {
      dependenciesTitle: '跨仓契约依赖',
      gatesTitle: '验收门禁',
      runsTitle: '关联运行节点',
      briefTitle: '任务简报',
      projectsTitle: '参与仓库',
      ownerLabel: '负责人',
      updatedLabel: '最近更新',
      activeRunsLabel: '活跃节点',
      blockedItemsLabel: '阻断项',
    },
    runs: {
      searchPlaceholder: '按节点编号、任务、仓库或分支筛选…',
      filterHarness: '执行引擎',
      allHarnesses: '全部引擎',
      filterState: '运行状态',
      allStates: '全部状态',
      filterMission: '所属任务',
      allMissions: '全部任务',
      columns: {
        run: '节点',
        project: '仓库',
        task: '子任务',
        harness: '引擎',
        progress: '步骤进度',
        state: '状态',
        elapsed: '耗时',
        lastEvent: '最新证据事件',
      },
    },
    artifacts: {
      searchPlaceholder: '搜索产物文件名、摘要、校验和或节点编号…',
      filterKind: '产物类型',
      allKinds: '全部类型',
      filterProject: '所属仓库',
      allProjects: '全部仓库',
      filterRun: '来源节点',
      allRuns: '全部节点',
      previewTitle: '产物内容预览',
      metadataTitle: '校验与溯源信息',
      checksumLabel: 'SHA-256 摘要',
      sizeLabel: '体积',
      createdAtLabel: '生成时间',
      sourceRunLabel: '来源节点',
      summaryLabel: '产物摘要',
      totalCountLabel: '件产物',
    },
    approvals: {
      pendingTab: '待审批',
      resolvedTab: '已处理',
      allTab: '全部记录',
      requestedBy: '发起引擎',
      requestedAt: '申请时间',
      riskLevel: '风险等级',
      requestedAction: '申请操作',
      rationale: '风险评估与上下文',
      evidenceTitle: '附带运行证据',
      linkedRun: '关联运行节点',
    },
    projects: {
      repositoryPath: '仓库路径',
      activeBranch: '当前分支',
      worktreeRoot: '隔离工作区根目录',
      writerLock: '写入互斥锁',
      writerLockFree: '空闲（可分配）',
      allowedHarnesses: '允许执行引擎',
      autoCrossReview: '自动异构交叉审查',
      enabled: '已开启',
      disabled: '未开启',
      policy: '仓库护栏策略',
      lastCommit: '最近提交',
      lastActivity: '最近活跃',
      activeRuns: '活跃节点',
    },
    settings: {
      sections: {
        harnesses: {
          title: '执行引擎路由与能力探针',
          subtitle: '管理本地编码执行引擎的连接模式、默认模型、并发上限、心跳超时与探针状态。',
          enabledLabel: '启用调度',
          modeLabel: '接入模式',
          endpointLabel: '本地入口 / 命令通道',
          defaultModelLabel: '默认模型',
          maxConcurrencyLabel: '最大并发槽位',
          stallTimeoutLabel: '卡死判定超时（秒）',
          heartbeatLabel: '心跳间隔（秒）',
          capabilitiesLabel: '探针声明能力',
          statusLabel: '在线状态',
          latencyLabel: '探针延迟',
          queueLabel: '排队深度',
          lastProbeLabel: '最近探针时间',
          notesLabel: '路由备注',
        },
        autonomy: {
          title: '自治等级与编排护栏',
          subtitle: '定义控制平面在写锁隔离、异构交叉审查与上下文交接方面的全局约束。',
          levelLabel: '默认自治模式',
          oneWriterLabel: '单仓库单写者互斥锁',
          oneWriterDesc: '同一代码库同时仅允许一个写权限运行节点，避免分支竞争与脏写。',
          crossReviewLabel: '强制异构交叉审查',
          crossReviewDesc: '要求由与执行节点不同的引擎审阅差异补丁与契约影响后才可放行。',
          contextCapsuleLabel: '自动生成上下文胶囊',
          contextCapsuleDesc: '在节点冻结检查点、阻断挂起或切换引擎时自动打包结构化交接上下文。',
        },
        workspace: {
          title: '隔离工作区与分支模板',
          subtitle: '规范每个运行节点的 Git Worktree 挂载根目录与分支命名约定。',
          worktreeRootLabel: '隔离工作区根目录',
          worktreeRootHint: '所有运行节点将在此目录下创建独立 worktree，避免污染主检出目录。',
          branchTemplateLabel: '工作分支命名模板',
          branchTemplateHint: '支持占位符：{type}、{project}、{task}、{runId}。',
        },
        approvals: {
          title: '人工审批触发器',
          subtitle: '配置哪些高影响操作会自动挂起运行并向人工审批队列推送请求。',
          lockReleaseLabel: '写入互斥锁释放 / 强制解锁',
          lockReleaseDesc: '当运行节点请求提前释放或抢占仓库写锁时触发审批。',
          contractChangeLabel: '跨仓契约接口变更',
          contractChangeDesc: '当补丁触及已冻结的跨项目接口定义或 Schema 文件时触发审批。',
          stagePromoteLabel: '测试快照晋升至预发槽位',
          stagePromoteDesc: '向共享预发契约槽位发布测试矩阵快照前需人工确认。',
          externalPushLabel: '远端推送与外部副作用',
          externalPushDesc: '拦截 git push、远端 PR 创建或外部部署等不可逆操作。',
        },
        preferences: {
          title: '控制台界面偏好',
          subtitle: '自定义界面语言、实时遥测模拟、信息密度与动效降级策略。',
          languageLabel: '界面语言',
          languageDesc: '默认使用中文工程术语，可随时无刷新切换为英文视图。',
          liveSimulationLabel: '实时遥测模拟',
          liveSimulationDesc: '开启后控制平面会持续推进运行计时并播报合成事件流。',
          densityLabel: '列表信息密度',
          densityComfortable: '舒展（默认）',
          densityCompact: '紧凑高密',
          motionLabel: '动效模式',
          motionFull: '标准动效',
          motionReduced: '减弱动效（无障碍）',
        },
      },
      savedToast: '平台配置已更新并生效',
      resetToast: '已恢复默认控制平面配置',
      probeToast: '能力探针已完成刷新',
    },
    emptyStates: {
      runs: {
        title: '暂无匹配的运行节点',
        description: '请调整执行引擎、状态筛选或搜索关键词后重试。',
      },
      artifacts: {
        title: '暂无匹配的产物记录',
        description: '当前筛选条件下没有产物，可重置筛选查看全部可审查交付物。',
      },
      artifactPreview: {
        title: '未选择产物',
        description: '从左侧列表选择任意补丁、测试报告、契约快照或上下文胶囊以审阅完整内容。',
      },
      approvals: {
        title: '当前审批队列已清空',
        description: '所有高风险操作均已裁决，新的闸口请求会自动出现在此处。',
      },
      missions: {
        title: '暂无协作任务',
        description: '点击右上角“新建协作任务”编排跨仓库目标与验收门禁。',
      },
      diffFiles: {
        title: '尚无代码差异文件',
        description: '该节点尚未产生工作区变更，待执行写入后将自动记录统一补丁。',
      },
      testCases: {
        title: '尚未执行测试套件',
        description: '当运行节点进入验证阶段后，各测试套件明细将实时汇总于此。',
      },
      rawLogs: {
        title: '暂无原始终端日志',
        description: '该节点当前处于排队或未挂载 PTY 状态，启动后会持续采集输出。',
      },
      events: {
        title: '暂无结构化事件',
        description: '等待控制平面接收到该节点的首条工具调用或状态上报事件。',
      },
      search: {
        title: '未找到相关结果',
        description: '尝试输入节点编号（如 RUN-2481）、仓库代号或页面名称。',
      },
    },
  },
  en: {
    meta: {
      appName: 'RELAY',
      appSubtitle: 'Agent Mission Control',
      documentTitle: 'RELAY — Agent Mission Control',
      demoBanner: 'Live local backend data · control plane connected',
      demoTag: 'Live data',
      localeLabel: 'Language',
      switchLocaleAria: 'Switch interface language',
      localeOptionZh: '中文',
      localeOptionEn: 'EN',
    },
    nav: {
      primaryAria: 'Primary navigation',
      workspaceAria: 'Workspace navigation',
      openNavAria: 'Open navigation',
      closeNavAria: 'Close navigation',
      breadcrumbAria: 'Breadcrumb',
      groups: {
        operations: 'Operations',
        governance: 'Evidence & Governance',
        platform: 'Platform',
      },
      primaryGroups: {
        workspace: 'Mission workspace',
        decisions: 'Action center',
        platform: 'Projects & engines',
      },
      routes: {
        overview: 'Overview',
        agents: 'Agents',
        spaces: 'Spaces',
        missions: 'Missions',
        collaboration: 'Collab room',
        runs: 'Runs',
        artifacts: 'Artifacts',
        approvals: 'Approvals',
        inbox: 'Decision inbox',
        projects: 'Projects',
        settings: 'Settings',
      },
      routeShort: {
        overview: 'Overview',
        agents: 'Agents',
        spaces: 'Spaces',
        missions: 'Missions',
        collaboration: 'Collab',
        runs: 'Runs',
        artifacts: 'Artifacts',
        approvals: 'Approvals',
        inbox: 'Inbox',
        projects: 'Projects',
        settings: 'Settings',
      },
      runnerHealthTitle: 'Harness health',
      operatorOnline: 'Operator online',
      operatorLabel: 'Human-in-the-loop active',
      pendingApprovalsLabel: 'pending approvals',
      commandTrigger: 'Search or jump…',
      commandTriggerAria: 'Search and open commands',
      serviceNominal: 'Control plane nominal',
      serviceNominalAria: 'Control plane service status nominal',
    },
    pages: {
      overview: {
        kicker: 'Multi-agent command',
        title: 'Mission overview',
        subtitle: 'Agent kanban, live telemetry, cross-repo topology, and human actions in one surface.',
      },
      agents: {
        kicker: 'Reusable personas',
        title: 'Agent profiles',
        subtitle: 'Define role, persona, system prompt, engine and model bindings, then reuse them across projects.',
      },
      spaces: {
        kicker: 'Long-lived collaboration boundary',
        title: 'Spaces',
        subtitle: 'Pin a roster of collaborating repositories; each task starts with coordinator-led analysis and repositories decide their own involvement and interfaces.',
      },
      missions: {
        kicker: 'Cross-repo orchestration',
        title: 'Missions',
        subtitle: 'Track shared contract dependencies, frozen checkpoints, and acceptance gates.',
      },
      collaboration: {
        kicker: 'Collaboration core',
        title: 'Collaboration room',
        subtitle: 'Threads, dependency edges, handoffs and human escalations per repository.',
      },
      inbox: {
        kicker: 'Human decisions',
        title: 'Decision inbox',
        subtitle: 'Resolve cross-repository escalations, conflicts and budget requests in one place.',
      },
      runs: {
        kicker: 'Execution nodes',
        title: 'Runs',
        subtitle: 'Inspect isolated worktree runs, step progress, cross-reviews, and live evidence.',
      },
      artifacts: {
        kicker: 'Auditable outputs',
        title: 'Artifacts',
        subtitle: 'Search and inspect patches, test reports, contract snapshots, context capsules, and raw logs.',
      },
      approvals: {
        kicker: 'Risk gates',
        title: 'Approvals',
        subtitle: 'Review writer-lock releases, contract promotions, and high-risk actions.',
      },
      projects: {
        kicker: 'Managed repositories',
        title: 'Projects',
        subtitle: 'Inspect repository writer locks, worktree roots, allowed harnesses, and review policies.',
      },
      settings: {
        kicker: 'Governance & routing',
        title: 'Settings',
        subtitle: 'Configure harness routing and capability probes, autonomy policies, workspace templates, approval triggers, and UI preferences.',
      },
    },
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
    harnessCapabilityLabels: {
      structuredEvents: 'Structured events',
      midRunInput: 'Mid-run guidance',
      pause: 'Pause',
      resume: 'Resume',
      approval: 'Approval gate',
      usage: 'Usage telemetry',
    },
    phases: {
      verifyingTests: 'Verifying tests',
      awaitingApproval: 'Awaiting approval',
      observingTraces: 'Observing traces',
      waitingOnContract: 'Waiting on contract',
      reviewingDiff: 'Reviewing diff',
      pausedByOperator: 'Paused by operator',
      evidenceAccepted: 'Evidence accepted',
      failedRecovery: 'Failed recovery checks',
      queued: 'Queued',
      reassigned: 'Reassigned harness',
    },
    actions: {
      newMission: 'New mission',
      guide: 'Guide',
      sendGuidance: 'Send guidance',
      pause: 'Pause',
      resume: 'Resume',
      cancel: 'Cancel',
      confirmCancel: 'Confirm cancel',
      keepRunning: 'Keep running',
      retry: 'Retry run',
      reassign: 'Reassign harness',
      acceptEvidence: 'Accept evidence',
      approve: 'Approve',
      reject: 'Reject',
      inspect: 'Inspect',
      openDrawer: 'Open run drawer',
      close: 'Close',
      resetFilters: 'Reset filters',
      clearSearch: 'Clear search',
      copy: 'Copy',
      copied: 'Copied',
      download: 'Export',
      probeAll: 'Probe all harnesses',
      probeOne: 'Run probe',
      saveConfig: 'Save settings',
      resetConfig: 'Reset defaults',
      viewArtifacts: 'View artifacts',
      viewRuns: 'View runs',
      viewDiff: 'View patch diff',
      viewLogs: 'View raw logs',
      exportCapsule: 'Export context capsule',
    },
    tooltips: {
      guideSupported: 'Send a new constraint or redirect to this active run',
      guideUnsupported: 'Guidance is not supported by this harness state',
      pauseUnsupported: 'Pause or resume is unavailable for this run',
      cancelSupported: 'Stop this run while preserving checkpoints and logs',
      cancelUnsupported: 'Terminal runs cannot be canceled again',
      retryUnsupported: 'Retry is only available for blocked, failed, or canceled runs',
      reassignUnsupported: 'Pause or stop an active run before reassigning its harness',
      acceptUnsupported: 'Resolve failing checks or pending approvals before accepting',
      probeHarness: 'Run a live health and capability probe against this harness',
      oneWriterPolicy: 'Enforces a single active writer lock per repository at any time',
      crossReviewPolicy: 'Requires a different harness than the implementer to review diffs before promotion',
      contextCapsulePolicy: 'Automatically packages a portable context capsule on checkpoint freeze or handoff',
    },
    drawer: {
      closeAria: 'Close run detail',
      sectionsAria: 'Run detail sections',
      tabs: {
        overview: 'Overview',
        steps: 'Steps',
        results: 'Results',
        activity: 'Activity',
        evidence: 'Diff & artifacts',
        controls: 'Controls',
      },
      labels: {
        mission: 'Mission',
        project: 'Project',
        harness: 'Harness',
        branch: 'Branch',
        worktree: 'Worktree',
        startedAt: 'Started',
        elapsed: 'Elapsed',
        stepProgress: 'Step progress',
        stepsCompleted: 'Completed steps',
        activeStep: 'Active step',
        toolCalls: 'Tool calls',
        duration: 'Duration',
        summary: 'Execution summary',
        contractImpact: 'Contract impact',
        crossReview: 'Heterogeneous cross-review',
        reviewer: 'Reviewer',
        updatedAt: 'Updated',
        acceptanceChecks: 'Acceptance checklist',
        testSuite: 'Test cases',
        unifiedDiff: 'Unified diff',
        rawLogs: 'Raw PTY logs',
        commit: 'Latest checkpoint',
        artifacts: 'Artifacts',
        diffFiles: 'Changed files',
        capabilities: 'Capabilities',
        blockedReason: 'Blocked reason',
        filesTouched: 'Files touched',
        testsPassed: 'Passed',
        testsFailed: 'Failed',
        testsSkipped: 'Skipped',
        noDrift: 'No contract drift',
      },
      controls: {
        guideTitle: 'Guide',
        guidePlaceholder: 'Add a constraint, redirect, or evidence request…',
        guideHint: 'Guidance is appended to the structured event log and forwarded to the harness.',
        pauseTitle: 'Pause or resume',
        pauseHint: 'Safely suspend or resume execution at the current checkpoint.',
        retryTitle: 'Retry',
        retryHint: 'Preserve failed attempt history and launch a fresh pass in the isolated worktree.',
        reassignTitle: 'Reassign harness',
        reassignHint: 'Hand off the context capsule to another allowed execution harness for this repo.',
        acceptTitle: 'Accept evidence',
        acceptHint: 'Mark this run accepted after verifying tests, cross-review, and contract impact.',
        cancelTitle: 'Cancel run',
        cancelConfirmTitle: 'Cancel this run?',
        cancelConfirmBody: 'Stops the active harness process and releases its writer lock while retaining logs and artifacts.',
      },
    },
    dialogs: {
      newMission: {
        title: 'New mission',
        closeAria: 'Close new mission dialog',
        nameLabel: 'Mission name',
        namePlaceholder: 'e.g. Checkout latency guardrails',
        ownerLabel: 'Owner',
        ownerPlaceholder: 'e.g. Maya Chen',
        projectsLabel: 'Target projects',
        briefLabel: 'Outcome & evidence brief',
        briefPlaceholder: 'Describe the outcome, constraints, and what evidence will prove completion…',
        submit: 'Create mission',
        cancel: 'Cancel',
        validationMissingName: 'Enter a mission name.',
        validationMissingProject: 'Select at least one target repository.',
      },
      commandPalette: {
        title: 'Search or jump',
        closeAria: 'Close command palette',
        searchPlaceholder: 'Search routes, actions, or active runs…',
        commandsAria: 'Commands',
        groups: {
          navigation: 'Navigation',
          actions: 'Actions',
          runs: 'Runs',
        },
        noResults: 'No matching routes, actions, or runs.',
        shortcutHint: 'Use ↑↓ to select, Enter to run, Esc to close',
      },
    },
    overview: {
      railMapTitle: 'Cross-repo rail map',
      livePanelTitle: 'On the wire',
      tickerTitle: 'Control plane ticker',
      activeMissions: 'Active missions',
      runningNodes: 'Running nodes',
      pendingApprovals: 'Pending approvals',
      writerLocks: 'Active writer locks',
      harnessesInMission: 'Harnesses in this mission',
      stepProgressSummary: 'Step progress',
      evidenceFirstNote: 'Progress reflects verified steps, tests, and checkpoints rather than self-reported percentages.',
      guidePlaceholder: 'Add a constraint, redirect, or evidence request for the runner…',
      allStepsDone: 'All steps completed',
      pendingStart: 'Waiting on lock or dependency',
    },
    missions: {
      dependenciesTitle: 'Cross-repo dependencies',
      gatesTitle: 'Acceptance gates',
      runsTitle: 'Linked runs',
      briefTitle: 'Mission brief',
      projectsTitle: 'Projects',
      ownerLabel: 'Owner',
      updatedLabel: 'Updated',
      activeRunsLabel: 'Active runs',
      blockedItemsLabel: 'Blocked items',
    },
    runs: {
      searchPlaceholder: 'Filter by run ID, task, project, or branch…',
      filterHarness: 'Harness',
      allHarnesses: 'All harnesses',
      filterState: 'State',
      allStates: 'All states',
      filterMission: 'Mission',
      allMissions: 'All missions',
      columns: {
        run: 'Run',
        project: 'Project',
        task: 'Task',
        harness: 'Harness',
        progress: 'Steps',
        state: 'State',
        elapsed: 'Elapsed',
        lastEvent: 'Latest event',
      },
    },
    artifacts: {
      searchPlaceholder: 'Search artifact filename, summary, checksum, or run ID…',
      filterKind: 'Kind',
      allKinds: 'All kinds',
      filterProject: 'Project',
      allProjects: 'All projects',
      filterRun: 'Run',
      allRuns: 'All runs',
      previewTitle: 'Artifact preview',
      metadataTitle: 'Provenance & integrity',
      checksumLabel: 'SHA-256 checksum',
      sizeLabel: 'Size',
      createdAtLabel: 'Created at',
      sourceRunLabel: 'Source run',
      summaryLabel: 'Summary',
      totalCountLabel: 'artifacts',
    },
    approvals: {
      pendingTab: 'Pending',
      resolvedTab: 'Resolved',
      allTab: 'All',
      requestedBy: 'Requested by',
      requestedAt: 'Requested at',
      riskLevel: 'Risk',
      requestedAction: 'Requested action',
      rationale: 'Risk rationale',
      evidenceTitle: 'Supporting evidence',
      linkedRun: 'Linked run',
    },
    projects: {
      repositoryPath: 'Repository path',
      activeBranch: 'Active branch',
      worktreeRoot: 'Worktree root',
      writerLock: 'Writer lock',
      writerLockFree: 'Free',
      allowedHarnesses: 'Allowed harnesses',
      autoCrossReview: 'Auto cross-review',
      enabled: 'Enabled',
      disabled: 'Disabled',
      policy: 'Repository policy',
      lastCommit: 'Last commit',
      lastActivity: 'Last activity',
      activeRuns: 'Active runs',
    },
    settings: {
      sections: {
        harnesses: {
          title: 'Harness routing & capability probes',
          subtitle: 'Manage local coding harness transport modes, default models, concurrency limits, timeouts, and probe telemetry.',
          enabledLabel: 'Enabled',
          modeLabel: 'Transport mode',
          endpointLabel: 'Local endpoint / command',
          defaultModelLabel: 'Default model',
          maxConcurrencyLabel: 'Max concurrency',
          stallTimeoutLabel: 'Stall timeout (s)',
          heartbeatLabel: 'Heartbeat interval (s)',
          capabilitiesLabel: 'Probed capabilities',
          statusLabel: 'Status',
          latencyLabel: 'Latency',
          queueLabel: 'Queue depth',
          lastProbeLabel: 'Last probe',
          notesLabel: 'Routing notes',
        },
        autonomy: {
          title: 'Autonomy & orchestration guardrails',
          subtitle: 'Define global control-plane constraints for writer isolation, heterogeneous cross-review, and handoff capsules.',
          levelLabel: 'Default autonomy level',
          oneWriterLabel: 'One writer per repository',
          oneWriterDesc: 'Restrict each repository to a single active writer lock at any time.',
          crossReviewLabel: 'Require heterogeneous cross-review',
          crossReviewDesc: 'Require a different harness than the implementer to inspect diffs before acceptance.',
          contextCapsuleLabel: 'Auto-generate context capsules',
          contextCapsuleDesc: 'Package a portable context capsule whenever checkpoints freeze, block, or reassign.',
        },
        workspace: {
          title: 'Isolated worktrees & branch template',
          subtitle: 'Configure the Git worktree mount root and branch naming template for launched runs.',
          worktreeRootLabel: 'Worktree root directory',
          worktreeRootHint: 'Every run mounts an isolated worktree under this directory to keep primary checkouts clean.',
          branchTemplateLabel: 'Branch naming template',
          branchTemplateHint: 'Supported placeholders: {type}, {project}, {task}, {runId}.',
        },
        approvals: {
          title: 'Human approval triggers',
          subtitle: 'Choose which high-impact actions automatically pause a run and enqueue an operator approval.',
          lockReleaseLabel: 'Writer lock release or force-unlock',
          lockReleaseDesc: 'Gate any request to release or preempt an active repository writer lock.',
          contractChangeLabel: 'Cross-repo contract modification',
          contractChangeDesc: 'Require approval whenever a diff touches frozen interface schemas or contracts.',
          stagePromoteLabel: 'Stage snapshot promotion',
          stagePromoteDesc: 'Confirm before publishing fixture snapshots into shared staging contract slots.',
          externalPushLabel: 'External push & side effects',
          externalPushDesc: 'Intercept git push, remote PR creation, or external deployments.',
        },
        preferences: {
          title: 'Console interface preferences',
          subtitle: 'Configure UI language, live telemetry simulation, layout density, and reduced-motion mode.',
          languageLabel: 'Interface language',
          languageDesc: 'Defaults to Chinese engineering copy with instant switching to English.',
          liveSimulationLabel: 'Live telemetry simulation',
          liveSimulationDesc: 'Continuously advances elapsed timers and synthetic control-plane events.',
          densityLabel: 'Table & panel density',
          densityComfortable: 'Comfortable (default)',
          densityCompact: 'Compact',
          motionLabel: 'Motion mode',
          motionFull: 'Full motion',
          motionReduced: 'Reduced motion',
        },
      },
      savedToast: 'Platform configuration saved',
      resetToast: 'Restored default control-plane settings',
      probeToast: 'Capability probe completed',
    },
    emptyStates: {
      runs: {
        title: 'No matching runs',
        description: 'Try a different harness, state filter, or search phrase.',
      },
      artifacts: {
        title: 'No matching artifacts',
        description: 'Adjust the kind, project, or run filters to view all auditable outputs.',
      },
      artifactPreview: {
        title: 'No artifact selected',
        description: 'Select a patch, test report, contract snapshot, or context capsule to inspect its contents.',
      },
      approvals: {
        title: 'Approval queue clear',
        description: 'Every high-risk gate has been decided. New requests will appear here automatically.',
      },
      missions: {
        title: 'No missions yet',
        description: 'Use "New mission" to coordinate a cross-repository objective and its acceptance gates.',
      },
      diffFiles: {
        title: 'No diff files yet',
        description: 'This run has not modified workspace files yet. Unified hunks appear once edits land.',
      },
      testCases: {
        title: 'No test cases recorded',
        description: 'Suite-level test results appear here once verification begins.',
      },
      rawLogs: {
        title: 'No raw PTY logs yet',
        description: 'This run is queued or has not streamed terminal output yet.',
      },
      events: {
        title: 'No structured events yet',
        description: 'Waiting for the first tool call or state update from this execution node.',
      },
      search: {
        title: 'No results found',
        description: 'Try searching by run ID (e.g. RUN-2481), project code, or route name.',
      },
    },
  },
}

export function getCopy(locale: Locale = DEFAULT_LOCALE): CopyDictionary {
  return copy[locale]
}
