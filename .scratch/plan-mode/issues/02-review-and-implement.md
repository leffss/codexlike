# 02 审阅并实施方案

Status: done

Blocked by: 01

实现 spec.md 中方案从流式输出、审阅修订到原任务实施的完整路径。上下文见 ../notes.md。

- [x] 计划模式 proposed_plan 块可阅读并流式更新，分片、未闭合块与代码示例正确处理。
- [x] 重启可恢复方案，修订取最新完整方案，历史方案可读。
- [x] 最新完整方案可点击「实施计划」，宿主校验归属与有效性，并固定默认模式发送实施指令。
- [x] 保留原任务上下文，重复点击不重复发送，失败可重试。
- [x] 相关类型检查与行为测试通过，在下游票追加接入说明。

## Comments

- 票01接入：`StoredMessage.collaborationMode` 与 `assistant-start.collaborationMode` 携本轮模式，缺失按 default；原始 content 完整保存，未解析 proposed_plan。请在 UI 流式段建立时承接 assistant-start 的模式（task-view 当前 start 仍不生成段），并在恢复时使用持久消息模式。
- `TaskPreferences.collaborationMode` 是下次发送偏好，不能拿它给已存在方案判定所属模式。`TaskApi.send` 最末参数增加 collaborationMode；宿主 `deliverMessage` 接收同名字段并在入口固定快照。内部消费显式传 default/plan，避免读取后改偏好。
- 实施 IPC 可复用发送链并固定 default，但须自建方案归属/完整性校验、互斥与失败可重试语义。票01未添加实施入口。UI 模式选择器 testid=`collaboration-mode-select`，共享 ComposerSelect 的 option/listbox 定位。

- 票02验收：共享 `parseProposedPlan` / `latestProposedPlan` 处理分片、未闭合标签、普通代码围栏与缩进；保留原文，按 assistant 消息模式流式与恢复呈现。新用户修订和不完整后续方案会作废旧入口，同一响应多段正文仅最新完整方案提供按钮。
- `tasks.implementPlan(taskId, messageId)` 从持久消息重新验证归属、最新性、完整性、任务模式与空闲状态，在准备前后复查并互斥，原任务按 default 发送。首条消息接受后才持久切换模式；启动失败保留方案可重试。
- 行为检查通过：core 解析测试；desktop 实施 IPC 3 条、连同 preload/workbench 相关 34 条；UI task-view/workspace-state 59 条、方案分段渲染与工作现场 30 条；三包 typecheck 及 e2e 定位规则通过。UI/desktop 构建与扩展 `test:e2e:plan-mode` 实跑通过。完整套件交由票03统一执行。
