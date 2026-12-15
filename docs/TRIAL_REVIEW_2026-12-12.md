# RELAY 真实试用问题说明（2026-12-12）

> 历史记录：下文端口、目录和截图只对应当次试用，不代表当前运行状态。现行复跑命令为 `npm run build` 和 `npm run test:acceptance`，处理结果见[驾驶舱改造记录](COCKPIT_REVIEW.md)。

## 环境

| 项 | 值 |
|---|---|
| 实例 | 独立进程 `node backend/dist/server.js`，`http://127.0.0.1:4098` |
| 数据 | `F:\tmp\测试项目群\.relay-live`（与开发库隔离） |
| 仓库 | `web-console`(WEB)、`api-gateway`(API)、`shared-contracts`(SHARED)，均为真实 git 仓库 |
| 引擎 | 本次演示使用 `backend/test/fixtures/fake-pi.cmd`（确定性、秒级）；三个仓库的允许引擎已统一为 **PI** |
| 浏览器 | 系统 Chrome，有头模式，CDP 端口 9223，保持运行 |
| 截图 | `F:\tmp\测试项目群\screenshots\live-*.png` |

> 真实 PI（已验证可用）：`pi 1.8.0`，RELAY 探针 `POST /api/v1/harnesses/PI/probe` 返回 200，bootstrap 中 PI `status=online`、`resolvedCommand=C:\Users\99546\AppData\Roaming\npm\pi.CMD`；`~/.pi/agent/settings.json` 为 provider=`deepseek`、model=`deepseek-flash`、thinking=`high`。本次演示为保证确定性使用 fake PI，未用真实 PI 跑完整需求（避免消耗额度）；去掉 `RELAY_PI_COMMAND` 覆盖即可切换为真实引擎。

## 试用路径（全部通过 UI 完成，除引擎改正）

1. `添加本机仓库` 注册 WEB → 通过。
2. 注册 API/SHARED：空状态入口消失，改走 `仓库管理 → 注册仓库`。
3. 因勾选器不可靠，通过 API `PATCH /projects/:id` 将三个仓库引擎统一为 `['PI']`。
4. `新建协作空间`，点选三个仓库（显示“已选择 3 个仓库”），创建成功。
5. 选择“开发”，输入需求：*新增结账接口：网关提供 POST /checkout 返回 orderId，前端接入并展示结果；分步实现并补充测试。* → 发送。
6. 约 2 秒内：分析完成（3 仓库）→ 计划自动对齐 → 生成 3 个步骤。
7. 点击右上 `开始并发干活` → 3 个步骤全部完成并由规则自动验收，任务进入 `completed`。
8. 打开 `api-gateway` 节点检查器：PI、分支 `relay/MSN-QDKCP1/API/TSK-27E0BS/RUN-AM859T`、`+72/-0`、3 测试通过、合并列车受阻 #1、异构审查已完成、接口 `checkout-api`。

**能力确认**：多仓分析分发、接口契约生成、计划对齐、步骤执行、规则验收、证据归档、测试矩阵、关系图、检查器、MCP（78 工具）、无头/有头 UI 均无页面错误或控制台错误。

## 流程问题

| # | 问题 | 证据 | 影响 |
|---|---|---|---|
| F1 | 进度几乎不可观察：分析→对齐→执行→交付在 2 秒内跳完，阶段条直接跳到“交付”，无逐阶段耗时/时间线 | `live-14-analysis-done.png`、`live-16-implemented.png`；顶部“时间线”按钮存在但内容为空 | 用户无法建立“系统正在做什么”的心智模型；换真实引擎变慢后仍缺少过程叙事 |
| F2 | 完成后仍显示“协调员下一步 · 开发” | `live-17-delivered.png` 左上角提示 | 与“全部就绪/已完成”矛盾，让人以为还有未完成动作 |
| F3 | “3 仓库 6 活跃 3/3 步骤”中“活跃”不收敛 | `live-17-delivered.png` 标题栏 | 已交付仍显示 6 活跃，指标语义不清 |
| F4 | 交付后没有显式“确认结果/接受交付”入口 | 仅步骤自动验收；整体交付靠用户自己判断 | 缺少闭环确认动作，也不便于留痕 |
| F5 | 注册第二个仓库入口深：首个仓库后空状态 CTA 消失 | `live-03`、`live-07-repo-manager.png` | 新用户容易卡住 |

## 交互问题

| # | 问题 | 证据 | 影响 |
|---|---|---|---|
| I1 | 允许引擎勾选器点击无效（三次尝试均未改变选中态），最终改用 API | 注册流程日志；`live-02-register-dialog.png` | 用户可能以为已取消 DSH/OPENCODE，实际仍全部允许 |
| I2 | “开始并发干活”是黑话，计划就绪时缺少“确认计划并开工”的说明 | `live-15-implementing.png` 上方按钮 | 用户不确定这一步会做什么、影响哪些仓库 |
| I3 | 检查器中 `pi-change.txt × SHARED/WEB` 只有红色符号，无解释 | `live-19-node-click.png` 右侧检查器 | 无法判断是冲突、覆盖还是提示 |
| I4 | 中英混排：检查器出现 “Collaborative verification recorded.” | 同上 | 中文界面出现未本地化引擎内容 |
| I5 | 右上角徽标“8”含义不明 | `live-17-delivered.png` 顶栏 | 点击前不知道是通知、待办还是队列 |
| I6 | 节点点击反馈延迟/无提示（首次误判为无反应，实为检查器异步渲染） | 本次两次尝试后才看到右侧面板 | 建议节点 hover 出现“点击查看详情”，点击后立即给出骨架屏 |

## 功能问题

| # | 问题 | 证据 | 影响 |
|---|---|---|---|
| B1 | 接口 `checkout-api` 已建立，但“字段级契约影响”显示“未发现可解析的契约字段” | `live-19-node-click.png` | 本次 fake 未改契约文件，可解释；但 UI 呈现为“已检查且无问题”，容易误读 |
| B2 | 合并列车“受阻 #1”未直接说明原因 | 检查器 | 需要再点“查看整列车”才知道是跨仓同名文件冲突 |
| B3 | 异构审查自动完成（PI 已完成），但触发时机与审查者不可见 | 检查器“异构审查”区 | 默认行为不透明，用户不知道何时被审查、结果在哪看 |

## 优化建议（按收益）

1. **任务进度流**：每个阶段/回合一行（时间、仓库、动作、耗时、结果），可展开；阶段条显示耗时与当前动作。
2. **完成态收口**：交付卡（测试数、证据、契约状态、跨仓冲突）+「接受交付 / 退回返工」；把“协调员下一步”替换为“已交付”。
3. **修正指标**：完成态“活跃”归零或改为“历史回合”；徽标 8 加 tooltip。
4. **注册流程**：支持连续添加（“再注册一个”），并在仓库管理里直接查看/修改允许引擎；勾选器改为整卡可点 + “仅 PI”快捷项。
5. **文案本地化**：“开始并发干活”→“确认计划并开始执行”，并说明将派发哪些仓库；引擎回传英文时展示“原文+未翻译”标记。
6. **冲突与契约提示**：`×` 悬停解释“同名文件被多个仓库修改”；契约无结果时写“本次未触及契约文件”。
7. **审查透明化**：显示自动审查的触发条件、审查者与结果入口。

## 复跑方式

```powershell
# 现行复跑方式（仓库根目录，使用已安装的系统 Chrome）
$env:PLAYWRIGHT_CHANNEL = 'chrome'
npm run build
npm run test:warroom -- --headed
```

真实 PI 已验证可用；如需跑真实推理任务：

```powershell
$env:RELAY_PI_COMMAND = 'pi'
# 重启服务后新建任务，观察真实耗时、日志流与推断质量
```


## 真实 PI 执行验证（2026-12-12 补充）

不是探针，而是通过平台真实派发一次运行：

| 项 | 结果 |
|---|---|
| 实例 | 独立进程端口 4100，数据 .relay-realpi，**未设置** RELAY_PI_COMMAND（走 PATH 上的真实 pi） |
| 仓库 | web-console（项目代码 PIREAL，允许引擎仅 PI） |
| 任务 | 单仓运行：写 pi-smoke.txt |
| 运行 | RUN-2PNR2D → **passed**，耗时 **30s**，状态流 running → waiting → passed |
| 产出 | 分支 relay/MSN-H9PSAN/PIREAL/TSK-V6W38F/RUN-2PNR2D，提交 3ed5807，pi-smoke.txt +1 行，内容为 hello from real pi |
| 用量 | 日志 usage：input 11678 / output 98 tokens，cost ≈ \.0018 |
| 模型 | opencode-go/deepseek-v4.1-flash（RELAY 读取 PI 原生配置） |
| 结论 | 平台调用真实 PI 可正常执行、流式输出、写入隔离工作区并提交检查点 |

**顺带发现**：启动时 RELAY_PROBE_ON_START=false，bootstrap 里 PI 显示 status=offline，但派发仍成功（运行时按需解析）。建议在 UI 上区分“未探针/离线”，避免误导。
