# 桌面 Orca 切换真实试用记录

> 日期：2026-12-25（本机 Windows x64）
> 结论：`MATRIX_STUDIO_ORCA_SWITCH_REAL_TRIAL_PASS`
> 范围：仅代表本机环境、本机代理与所列模型，不是对其他云厂商、第三方网关或全部模型的通用兼容承诺。真实验证脚本保留在仓库外（不作为确定性测试运行，也不随包分发），真实模型调用会消耗本机账号额度。

## 环境

- 真实构建页面（`frontend/dist`）+ 真实后端（`backend/dist/server.js`）+ 真实模型，非 fixture 回复。
- 自定义 HTTP 供应商协议：`openai-responses`（`POST <base>/responses`），凭据通过环境变量引用 `env:MATRIX_STUDIO_KEY_MAGPIE` 注入，密钥与代理地址未写入仓库；测试覆盖时另走了 `openai-compatible` 适配器与对话路径。
- 本机代理 baseURL：`http://127.0.0.1:3425/v1`（来自本机 OpenCode 配置）。
- 视觉模型：`opencode-go/gemini-4-argon`；纯文本模型：`deepseek/deepseek-v4-pro`。
- 数据目录、临时 Git 仓库与截图位于独立临时目录；截图未提交到仓库。

## 试用步骤与结果

1. **启动真实工作台**：页面加载、导航与新建会话入口可见，无页面异常或控制台错误。
2. **通过设置页添加并验证供应商**：在「设置 → 供应商」添加 `openai-responses` 供应商，连接测试通过；探测模型后，`gemini-4-argon` 标记为「图文」，`deepseek/deepseek-v4-pro` 标记为纯文本；仅导入这两个模型，模型目录中视觉标记与探测一致。
3. **图片标注加入草稿**：选择视觉模型，附加测试 PNG；打开待发送缩略图的图片查看器并进入「标注」，放置图钉并填写说明；点击「加入草稿」后，标注 PNG（`annotated-*.png`）与说明追加到输入框草稿，已有图片保留、不自动发送；移除多余标注图后原待发送图片仍在。
4. **多模态首轮对话**：发送图片与提示，真实流式回复返回 `VISION42`；已发送消息显示可加载缩略图，点击可打开图片查看器（会话 `CNV-D6T5KH`）。
5. **无图追问携带历史图片**：发送不带图片的追问，真实模型仍依据上一轮图片回复 `VISION42`，generation usage 的 `inputTokens > 0`。
6. **真实工具审批（全局待审批面板）**：关联测试项目后，模型发起 `studio_create_space`；时间线出现“等待批准”卡片，待审批计数变为 1；按 `Ctrl+I` 打开全局待审批面板并批准，工具真实创建协作空间 `SPC-DY8YPZ`，时间线记录 `decision=approved`，模型回复引用真实空间 ID/名称。
7. **完全访问下自动执行命令**：把会话权限设为 `full_access` 后，模型发起 `studio_run_command`；工具未等待人工批准（`decision=auto`）并真实返回 stdout 标记 `ORCA_TRIAL_RUN_my2gkz9r`，模型回复引用该标记。
8. **真实 CLI 冒烟**：对同一真实后端运行 `matrix status`、`matrix projects list`、`matrix conversations show <id>`、`matrix session-permission default show`，均返回退出码 0 与 `ok: true`。
9. **390 浅色响应式**：在 390×844 浅色主题下重载多模态会话，图片缩略图可见，页面无横向溢出。

## 证据与截图

- 通过标记与步骤输出：

  ```text
  TRIAL_STEP provider-probe-import {"vision":"Gemini 4 Argon","text":"DeepSeek V4 Pro"}
  TRIAL_STEP multimodal-first-turn CNV-D6T5KH
  TRIAL_STEP multimodal-followup-history
  TRIAL_STEP tool-approval-create-space {"spaceId":"SPC-DY8YPZ"}
  TRIAL_STEP full-access-run-command ORCA_TRIAL_RUN_my2gkz9r
  TRIAL_STEP cli-live-smoke
  TRIAL_STEP responsive-390-light
  MATRIX_STUDIO_ORCA_SWITCH_REAL_TRIAL_PASS
  ```

- 本机临时截图（未入库）：供应商探测导入 1440 深色、图片标注 1440 深色、多模态会话 1440 深色、全局待审批面板 1440 深色、工具执行完成会话 1440 深色、多模态会话 390 浅色。

## 边界

- 本次综合试用只验证上述供应商配置、两个模型与列出的用户路径；不证明其他模型/供应商的工具调用、视觉或流式兼容性。
- 图片与文本/代码附件内容会随当前轮发往上游模型并离开本机；历史图片仅对视觉模型按限制携带，过期/缺失历史图跳过。
- 工具调用仍受会话权限、工具目录与会话成员项目范围限制；`full_access` 仅跳过本会话工具审批，不构成 OS 沙箱。
