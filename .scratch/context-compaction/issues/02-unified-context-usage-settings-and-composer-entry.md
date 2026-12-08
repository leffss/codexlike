# 02: 单一口径上下文用量、执行设置自动压缩开关与输入框容量指示 / 一键压缩

**What to build:** 建立以「最近一次主执行模型真实输入 token 数为锚点 + 后续新增内容估算（尚未请求模型或刚完成压缩后以含系统提示与工具定义的全量估算兜底）」为唯一权威口径的**上下文用量**计算，统一驱动检查点前后用量对比、`/status` 报告、输入框工具栏上下文用量指示器与高水位告警。**执行设置**分区新增「自动压缩」开关（默认开启）并将原告警阈值升级为自动压缩触发水位（默认 80%，范围 50–95%，兼容存量配置）；工作台输入框工具栏上线紧凑的上下文用量指示器，悬停或展开可看 `当前上下文用量 / 模型窗口` 明细与一键手动压缩按钮（与 `/compact` 等效），且自动压缩开启期间不再反复弹出让用户手动执行 `/compact` 的冗余告警 toast。

**Blocked by:** 01: 非破坏性双坐标压缩检查点、高保真手动 `/compact [要求]` 与消息流内联卡片

**Status:** done

依据：父规格 `spec.md` 的 User Stories 2、8–10、20；ADR 0017、ADR 0029、ADR 0047。实施前先读父目录 `spec.md`、`notes.md` 及本票下方由票 `01` 留下的衔接 Comments。

- [x] 实现统一的**上下文用量**跟踪与计算：收到主执行模型有效真实输入 token 计数时校准基线锚点，后续新增消息与工具结果按增量叠加；首次调用前、生成新**压缩检查点**后尚未发起主请求前、或系统资源/工具表变化后，按包含系统提示词、规范与技能目录、工具定义及当前有效上下文的全量估算兜底。
- [x] 压缩辅助请求与完成判定辅助请求的真实消耗继续计入只增不减的**任务用量**（ADR 0029），但绝不覆盖主执行上下文的基线锚点；压缩检查点记录的压缩前/后用量与 `/status` 展示的上下文用量及最近检查点摘要（时间、自动/手动触发方式、前后用量变化）全部统一到该口径。
- [x] **执行设置**新增「自动压缩」布尔开关（默认开启），原上下文百分比阈值演进为自动压缩触发水位（默认 80%，整数范围 50–95%，非法或越界读取回退默认值，无该新字段的存量设置文件平滑补齐默认开启），并在设置页「执行」分区与设置搜索中完整呈现与校验，保存反馈文案同步更新。
- [x] 已有任务的工作台输入框工具栏展示紧凑的上下文用量指示器（反映当前窗口占比与视觉水位；新建任务未建记录态不干扰起始页布局），悬停或点击浮层展示 `当前上下文用量 / 模型窗口 tokens（百分比）`、当前自动压缩开关状态及「立即压缩上下文」操作按钮（任务空闲时点击直接触发手动压缩，忙时禁用并说明原因）。
- [x] 右下角高水位上下文告警 toast 改为仅在「用户关闭了自动压缩且用量达到设定水位」或「刚完成压缩后上下文用量仍高于设定水位」时提示；自动压缩开启且正常工作期间不弹出冗余手动压缩提示。
- [x] 补齐 Agent Core 用量锚点校准测试、宿主状态组装与执行设置存储测试、设置页与工作台工具栏渲染测试（含无窗口静态渲染降级检查），所有检查直接运行退出码为 0。

## 衔接要求

上下文用量读取接口与自动压缩设置 resolver 须可直接供主任务回合循环与子代理循环在每次模型调用前低开销查询（不产生跨进程往返阻塞），为票 `03` 与票 `04` 提供干净的触发判断入口。

完成时向票 `03`、`04`、`05` 的 `## Comments` 追加上下文用量接口符号、执行设置 resolver 名称及输入框工具栏指示器/按钮的 `data-testid`。

## Comments

- 2026-12-08：用户已确认规格与五票拆分；等待票 `01` 完成后启动。
- 2026-12-08（票 `01` 衔接交付，`context-compaction-01` @ `5d64189`）：
  - **检查点持久化符号与 Schema**：
    - SQLite 表 `compact_checkpoints`（位于 `packages/agent-core/src/task/persistence.ts`，已纳入 `TASK_RELATED_TABLES` 随单任务永久删除与项目移除级联删除），核心字段含 `id`、`task_id`、`trigger`（`"manual" | "auto"`）、`created_at`、`after_message_id`、`turn_id`、`after_tool_round_id`、`retained_boundary`（`"turn" | "intra-turn"`）、`retained_message_id`、`retained_tool_round_id`、`summary`、`focus`、`compacted_messages`、`compacted_tool_rounds`、`kept_rounds`、`kept_tool_rounds`、`context_tokens_before`、`context_tokens_after`。
    - 持久化方法：`TaskPersistence.insertCompactCheckpoint(record)`、`TaskPersistence.listCompactCheckpoints(taskId)`。
    - 管理器方法：`TaskManager.compactCheckpoints(taskId)`、`TaskManager.latestCompactCheckpoint(taskId)`、`TaskManager.latestCompact(taskId)`（同时兼容投影最新检查点或旧版 `compact_records`）、`TaskManager.toolCalls(taskId)`。
    - 类型符号（`@codexlike/agent-core`）：`CompactTrigger`、`CompactRetainedAnchor`、`CompactCheckpointRecord`、`CompactResult`（返回 `checkpoint`）、`TranscriptItem` 新增 `{ kind: "compact-checkpoint"; checkpoint }`、`TaskEvent` 新增 `{ type: "compact-checkpoint"; checkpoint }`。
  - **上下文组装与用量入口**：
    - 浏览器安全纯函数模块 `packages/agent-core/src/context/checkpoint-context.ts`（已从 `@codexlike/agent-core` 导出）：`assembleCheckpointModelContext`、`estimateAssembledHistoryTokens`、`formatLiveContextSnapshot`、`formatTurnToolTrajectory`、`sliceRetainedMessagesFromCheckpoint`、`composeCheckpointModelPayload`、`groupMessageExchanges`、`summarizeToolCallArguments`。
    - 宿主状态组装：`packages/desktop/src/tasks/status.ts` 的 `buildTaskStatus` 已接收 `checkpoints`、`toolCalls`、`liveSnapshot`，当前以 `assembleCheckpointModelContext` + `estimateAssembledHistoryTokens` 估算最新检查点之后的上下文用量；票 `02` 在此替换为单一口径「真实输入 token 锚点 + 增量 / 全量兜底」并同步填充 `compactHistory` 写入检查点的 `contextTokensBefore` / `contextTokensAfter` 与 `/status` 展示。
    - IPC：`IPC.tasks.compact(taskId, providerProfileId, model?, focus?)` 返回 `Omit<CompactResult, "keptMessages">`（含 `checkpoint`）。
  - **新增 / 变更的 `data-testid`**：
    - 检查点卡片：`compact-checkpoint`（带 `data-checkpoint-id` 与 `data-trigger="manual"|"auto"`）、`compact-checkpoint-toggle`、`compact-checkpoint-trigger`、`compact-checkpoint-scope`、`compact-checkpoint-tokens`、`compact-checkpoint-content`、`compact-checkpoint-focus`；侧栏导出按钮：`export-task-button`。
    - 开合记忆键：`useCollapseState(\`checkpoint-\${checkpoint.id}\`, false)`；`packages/ui/src/lib/turn-view.ts`的`isHideableSegment`对`"compact-checkpoint"`返回`false`（「只看正文」下常驻可见）。
  - **旧归档兼容分支注意事项**：
    - 存量任务的 `compact_records`、`messages(compacted = 1)`、`messages(role = 'compact-summary')`、`IPC.tasks.compactedMessages` 及 `MessageStream.tsx` 中的 `CompactSummaryBlock` / `CompactedOriginals`（`message-compact-summary`、`compact-summary-toggle`、`compact-summary-content`、`compact-load-originals`、`compact-original-messages`）均保留为只读兼容路径，切勿移除。
    - 新压缩检查点绝不写 `compacted = 1` 或 `role = 'compact-summary'`；`MessageStream.tsx` 构造 `proposalMessages` 时已显式跳过 `compact-checkpoint`，以保证 Plan Mode 未实施的 `<proposed_plan>` 及其「实施计划」入口跨检查点持续有效。

- 2026-12-08：实现完成（`context-compaction-02` 提交 `010aba0`）并无冲突合入 `feat/context-compaction`（`a4cd907`）。已全量通过 `pnpm build`、`check:adr`、`check:e2e-locators`、`check:e2e-scripts`、`lint`、`typecheck`、`test` 及 Electron E2E（`compact`、`commands`，退出码均为 0），并已向票 03 / 04 / 05 追加衔接说明。
