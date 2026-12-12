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
npm --prefix backend test          # 53 项
npm --prefix frontend run typecheck
npm --prefix frontend run lint
npm --prefix frontend run build
```

## 已知的下一步

- `plans.ts` 的步骤生命周期（retry/accept/rework/skip/advance）仍与计划版本同文件，可迁往 `steps.ts`，并把 `interfaces`/`verification` 的 `invalidateDependentSteps` 端口改指向它。
- 各子域仍共享 `CollaborationContext`（11 个依赖），可逐步替换为各自的 `XxxDeps`。
- `WarRoomCanvas.tsx` 的交互层尚未拆出子组件与 hook。
