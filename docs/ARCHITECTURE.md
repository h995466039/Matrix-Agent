# RELAY 架构与扩展点

这份文档描述 2026-12 架构重构后的模块边界。新增功能时先在这里找到落点，尽量只加文件、不改老文件。

## 分层

```
routes/ (HTTP 边界)        mcp/tools/ (AI 边界)
        \                    /
         services 门面与装配
                 |
   collaboration/ 协作域（每个子域一个文件）
                 |
   steps-store / runs/store （行级数据访问）
                 |
        SQLite (node:sqlite, WAL)
```

依赖方向只能自上而下；下层不得反向 import 上层。

## 模块地图

| 位置 | 职责 | 扩展方式 |
|---|---|---|
| `backend/src/routes/*.ts` | 91 条 REST 路由，按域拆分 | 新增域：加一个 `registerXxxRoutes` 并在 `routes/index.ts` 注册 |
| `backend/src/mcp/tools/*.ts` | 78 个 MCP 工具，按域拆分 | 新增工具：在对应域文件追加，或新建域文件并在 `tools/index.ts` 汇总 |
| `backend/src/types/domain.ts` | 前后端唯一线协议 | 改字段只改这里；前端 `types.ts` 通过 `export type *` 自动跟随，漂移会直接编译失败 |
| `backend/src/collaboration/delivery.ts` | 交付轮次标识及批量状态投影 | 复用步骤、验证与决策，不另外保存可漂移的完成态 |
| `backend/src/collaboration/steps-store.ts` | 计划/步骤/接口/验证的行级读写 | 新增查询：加一个显式接收 `db`（必要时 `events`）的函数 |
| `backend/src/collaboration/{plans,analysis,turns,threads,verification,interfaces,memory,outbox,prompts}.ts` | 协作子域 | 新子域：新建文件，构造函数声明所需能力；通过窄端口（`Pick<Service, 'method'>`）引用其他域，不传整个服务 |
| `backend/src/collaboration/domain.ts` | 子域内核：共享依赖、coordinator kernel、跨域小助手 | 只放「两个以上子域都要用」的能力 |
| `backend/src/run-manager.ts` + `runs/{store,reader}.ts` | 运行生命周期 / 行读取 / 只读投影 | 新查询进 reader，新写入走 manager |
| `frontend/src/components/warroom/*Model.ts`, `*Layout.ts` | 纯模型/布局函数（无 React） | 新算法放这里，可独立测试 |
| `frontend/src/api.ts` + `types.ts` | 唯一的 API 客户端与类型入口 | 新接口加函数；类型不手写 |

## 子域之间的规则

1. **最小能力**：构造函数只声明真正用到的依赖。跨域调用优先用 `Pick<OtherService, 'a' | 'b'>` 端口，而不是拿整个服务或整个 `CollaborationContext`。
2. **数据访问下沉**：任何「拼 SQL」的代码进 store 层，领域层只表达规则。
3. **晚绑定**：出现构造期循环（如 `plans` 需要触发 `verification`，`verification` 又需要 `plans` 的能力）时，用 `setXxx()` 注入 + 窄端口，不要互相 import 实例。
4. **纯函数外置**：提示词、验收判定、outbox 解析这类无副作用逻辑放 `prompts.ts` / `outbox.ts`，不要方法化到领域类上。
5. **门面只装配**：`collaboration-service.ts` 负责构造子域、连接 ports、转发公共 API；新增编排逻辑优先落在子域里。

## 验证

```bash
npm --prefix backend run typecheck
npm --prefix backend test
npm --prefix frontend run typecheck
npm --prefix frontend run lint
npm --prefix frontend run build
```

## 已知的下一步

- `plans.ts` 的步骤生命周期（retry/accept/rework/skip/advance）仍与计划版本同文件，可迁往 `steps.ts`，并把 `interfaces`/`verification` 的 `invalidateDependentSteps` 端口改指向它。
- 各子域仍共享 `CollaborationContext`（11 个依赖），可逐步替换为各自的 `XxxDeps`。
- `WarRoomCanvas.tsx` 尚可继续拆分轨道手势与回放时钟。

### 驾驶舱演进落点

全局控制塔的事实模型、`CockpitSnapshot`、调度门槛和前端重构路线见
[`COCKPIT_EVOLUTION_BLUEPRINT.md`](COCKPIT_EVOLUTION_BLUEPRINT.md)。新增全局驾驶舱能力时，
先扩展后端只读投影和事件契约，再接入 `frontend/src/state/cockpit.ts` 与
`frontend/src/components/cockpit/`，不要在 `App.tsx` 或现有任务画布中继续拼接跨任务状态。


## 扩展点（2026-12 追加）

### 新增一种回合类型

1. 在 `backend/src/types/domain.ts` 的 `TurnKind` 联合里加成员；
2. 在 `backend/src/collaboration/turn-protocols.ts` 的 `TURN_PROTOCOLS` 加一条协议块（或新建文件后并入注册表）。

`prepareTurn` 不需要改动——它只做共享装配，然后 `sections.push(...turnProtocol(run.turn_kind))`。

### 新增或收紧一个运行状态

只改 `backend/src/run-state.ts` 的 `RUN_TRANSITIONS` 表。断言挂在 `RunManager.updateRun`（唯一状态写入口），任何越权转移会直接抛错；终端态集合在 `TERMINAL_RUN_STATES`。

### 前端状态

按域放 `frontend/src/state/`，每个域一个 hook，App 只做装配：

| 域 | 文件 |
|---|---|
| 运行事件归并（纯函数） | `runUpdates.ts` |
| SSE 订阅与防抖 | `useEventStream.ts` |
| 反馈提示 | `useToast.ts` |
| 任务快照与请求竞态 | `missionSnapshot.ts` |
| 空间/任务选择 | `useMissionSelection.ts` |
| 浮层与抽屉 | `useOverlayState.ts` |
| 主题/缩放/侧栏 | `usePreferences.ts` |

新增界面的临时状态时，先判断属于哪个域；不属于任何域再新建 `useXxx.ts`，不要塞回 App。服务端数据缓存（spaces/missions/runs/...）仍留在 App，属于数据层而非 UI 状态。

### 前端命令表单（WarRoomCanvas 拆分后）

| 模块 | 职责 |
|---|---|
| `state/mentions.ts` | `@仓库` 匹配、候选过滤、插入文本与光标计算（纯函数） |
| `state/workspace.ts` | 引擎探测语义、跨任务待办去重与近期/历史回合归并 |
| `state/useCommandComposer.ts` | 草稿、受众目标、任务意图、发送态、光标追踪、`@` 键盘交互与提交 |
| `components/warroom/CommandBar.tsx` | 表单标记：受众菜单、textarea、提及浮层、发送按钮 |

`WorkspaceHome` 通过 bootstrap 展示跨空间任务与待处理事项。`WarRoomCanvas` 负责视图切换、轨道和回放；`TaskOverview` 组合任务摘要、仓库状态、`MissionProgress` 时间线与交付卡。`CommandBar` 使用原生受众选择器和 `useCommandComposer`，`RunArtifacts` 按需读取本轮产物。任务页、星图和空间全景按需加载。

**新增表单能力时**：输入/发送相关加在 `useCommandComposer`，纯文本运算加在 `mentions.ts`，新 UI 元素加在 `CommandBar`；不要再把状态塞回画布。
