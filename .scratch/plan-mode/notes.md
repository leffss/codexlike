# 计划模式设计记录

## 已确认决定

- 计划模式承载实施前调查、需求澄清和方案讨论，最终提交供用户审阅的实施方案。
- 参考 OpenAI Codex 行为，保留终端调查与检查能力，由模式提示约束代理执行用于完善方案的操作。
- 计划模式禁止调用 update_plan，工作计划与计划模式各自承担既有职责。
- 完整方案使用 proposed_plan 块表达，界面提供「实施计划」入口。
- 首版在原任务保留上下文实施。点击后切回默认模式并发起实施回合。
- 输入框模式选择器与 /plan 均作为入口，新建和已有任务都可使用，选择按任务保存。
- 发送时固定模式快照，排队消息按提交时的模式执行。

## 仓库接入事实

- AgentTask.sendMessage 每轮组装工具表与系统提示，PLAN_USAGE_POLICY 当前常驻，需要按模式选择策略。
- ask_user_question 已支持阻塞、回答、自定义答案、持久化和中断，可复用其问答交互。
- desktop task-ipc 统一接收用户发送、队列发送和目标续跑。
- 输入队列与应用任务队列已有发送偏好快照，模式应进入相同的数据路径。
- 工具 permission 是审批分类，浏览器截图与子代理工具均存在 readonly 分类下的副作用。
- 活跃目标会自主续跑，普通用户消息在其暂停或完成后消费。计划模式与目标激活的组合仍需确定。

## 上游依据

- https://github.com/openai/codex/blob/main/codex-rs/collaboration-mode-templates/templates/plan.md
- https://github.com/openai/codex/blob/main/codex-rs/core/src/tools/handlers/plan.rs
- https://github.com/openai/codex/blob/main/codex-rs/tui/src/chatwidget/plan_implementation.rs
- https://github.com/openai/codex/blob/main/codex-rs/utils/stream-parser/src/proposed_plan.rs

## 最终 review 修复

- 同一响应的方案可能被工具或思考事件隔成多个正文段。共享解析器现提供原始正文偏移，消息流先按整份响应解析，再将方案内容映射回各段，保持过程时序及最新完整方案的唯一实施入口。
- Markdown 围栏与标签本身跨段时，沿用全文块界限，并保留续段围栏语言上下文；原始正文持久化不变。公开 task event → MessageStream 回归覆盖流式、终态、恢复与实施回调。
- 已移除 ToolCallRow/SubagentMessageRow 无实际列对应的 collaboration_mode 类型字段，仅消息保留模式列。
- 修复验证：相关 UI 69 tests、共享解析器测试及 UI typecheck 通过；Electron e2e 统一交票 03 验收代理运行。
