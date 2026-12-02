# 02 审阅并实施方案

Status: ready-for-agent

Blocked by: 01

实现 spec.md 中方案从流式输出、审阅修订到原任务实施的完整路径。上下文见 ../notes.md。

- [ ] 计划模式 proposed_plan 块可阅读并流式更新，分片、未闭合块与代码示例正确处理。
- [ ] 重启可恢复方案，修订取最新完整方案，历史方案可读。
- [ ] 最新完整方案可点击「实施计划」，宿主校验归属与有效性，并固定默认模式发送实施指令。
- [ ] 保留原任务上下文，重复点击不重复发送，失败可重试。
- [ ] 相关类型检查与行为测试通过，在下游票追加接入说明。

## Comments

- 票01接入：`StoredMessage.collaborationMode` 与 `assistant-start.collaborationMode` 携本轮模式，缺失按 default；原始 content 完整保存，未解析 proposed_plan。请在 UI 流式段建立时承接 assistant-start 的模式（task-view 当前 start 仍不生成段），并在恢复时使用持久消息模式。
- `TaskPreferences.collaborationMode` 是下次发送偏好，不能拿它给已存在方案判定所属模式。`TaskApi.send` 最末参数增加 collaborationMode；宿主 `deliverMessage` 接收同名字段并在入口固定快照。内部消费显式传 default/plan，避免读取后改偏好。
- 实施 IPC 可复用发送链并固定 default，但须自建方案归属/完整性校验、互斥与失败可重试语义。票01未添加实施入口。UI 模式选择器 testid=`collaboration-mode-select`，共享 ComposerSelect 的 option/listbox 定位。
