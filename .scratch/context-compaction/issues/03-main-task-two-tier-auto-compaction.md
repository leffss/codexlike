# 03: 主任务跨轮与单回合两级自动上下文压缩

**What to build:** 当「自动压缩」开启时，主任务在新回合发送前以及单回合长工具循环中途达到触发水位即自动执行上下文减负，无需用户手动干预：单回合工具循环中途优先执行零模型调用的第一级减负——将较早**工具轮次**的大体积工具结果折叠为携带**工具结果快照** `ref` 的紧凑存根（模型仍可按需分页补读）；仅当折叠后仍超水位时，才自动发起第二级模型**压缩检查点**（严格按配对边界保留本轮起始输入与最近完整工具轮次，并在消息流该工具轮次后内联展示自动压缩检查点卡片）。自动压缩期间底部运行状态平滑显示「正在自动压缩上下文…」，与所属回合共用并发席位及停止信号、不单独发系统级后台任务通知；若摘要模型请求异常，自动回退到确定性紧急瘦身以保住当前长回合不断流。

**Blocked by:** 02: 单一口径上下文用量、执行设置自动压缩开关与输入框容量指示 / 一键压缩

**Status:** done

依据：父规格 `spec.md` 的 User Stories 1、5、12、21–26；ADR 0036、ADR 0043、ADR 0047。实施前先读父目录 `spec.md`、`notes.md` 及票 `01`、`02` 写入本票的衔接 Comments。

- [x] 跨轮边界自动触发：自动压缩开启时，新用户消息发起首轮主模型请求前若预计**上下文用量**达到或超过 `模型上下文窗口 × 触发水位`，自动先生成跨轮**压缩检查点**并以新上下文发起请求；自动压缩关闭时不自动触发。
- [x] 单回合工具循环第一级零成本减负：工具轮次完成后若上下文用量触线，先保留最近若干个工具轮次结果不动，将更早工具轮次的大体积工具输出在待发送模型上下文中原地替换为确定性紧凑存根（保留工具名、参数摘要、成败、原始规模及 `read_tool_result` 的快照 `ref`，移除旧轮次内联图片二进制仅留路径说明，且不改动持久层原始工具记录与快照）；若折叠后用量已回落至安全恢复线以下，零额外模型调用直接继续生成。
- [x] 单回合工具循环第二级模型检查点：第一级折叠后仍超水位时，自动调用模型生成回合中途压缩检查点，归纳此前历史轮次与本回合较早工具轮次，严格按配对边界保留本回合起始输入与最近若干个完整配对的 `assistant tool-call` / `tool-result` 工具轮次（最近工具轮次过大时自适应递减保留轮次数或折叠其大输出，绝不产生孤立未配对的工具调用或结果），随后无缝继续当前工具循环。
- [x] 单回合防死循环冷却保护：若完成第二级压缩后因超大系统提示或单轮必需载荷仍处高水位，在继续推进若干工具轮次或产生显著新增输入前不连续重复发起模型摘要，防止原地死循环。
- [x] 自动压缩异常确定性降级：第二级摘要模型请求失败（网络错误、限流、空/坏输出，非用户主动点击停止）时，不终止当前执行回合，自动回退到确定性紧急瘦身（折叠全部旧工具大输出 + 按整轮边界裁剪最早上下文并附确定性裁剪说明与活跃现场快照）继续执行；仅最小必需单轮请求本身超出窗口时才报上下文超限错误。
- [x] 运行态与消息流联动：自动压缩进行期间底部进度展示「正在自动压缩上下文…」，共用所属回合的执行标识、并发席位与停止信号（用户点击停止立即中断整个回合并丢弃未落盘的压缩，不写假消息），不单独触发系统级**后台任务通知**（ADR 0043）；回合中途产生的自动压缩检查点在消息流中按真实过程段顺序内联展示。
- [x] 通过 Agent Core 脚本化多轮工具循环集成测试（断言第一级零模型请求存根折叠后真实请求体积显著下降且 `read_tool_result` 仍可补读、第二级检查点工具配对完整、摘要故障自动降级不断流、防死循环冷却与停止中断行为）及宿主/UI 状态测试验证，所有检查直接运行退出码为 0。

## 衔接要求

将「单回合两级减负（旧工具快照存根折叠 + 模型结构化交接压缩 + 摘要失败确定性瘦身 + 冷却保护）」封装为与具体主任务持久表解耦的深模块，使票 `04` 的子代理循环可直接复用同一核心减负模块，票 `05` 的目标模式续跑循环可直接复用跨轮与回合内自动压缩。

完成时向票 `04` 与票 `05` 的 `## Comments` 追加两级减负深模块符号、自动压缩阶段事件名及消息流/运行指示相关 `data-testid`。

## Comments

- 2026-12-08：用户已确认规格与五票拆分；等待票 `02` 完成后启动。
- 2026-12-08（票 `01` 衔接交付，`context-compaction-01` @ `5d64189`）：
  - **检查点持久化符号与双坐标预留（无需改表）**：
    - SQLite 表 `compact_checkpoints`（`packages/agent-core/src/task/persistence.ts`，已在 `TASK_RELATED_TABLES` 中级联删除）原生支持 `trigger: "manual" | "auto"`、时间线坐标（`afterMessageId`、`turnId`、`afterToolRoundId`、`createdAt`）以及单回合工具循环中途检查点的保留起点 `retainedFrom: { boundary: "intra-turn"; turnMessageId: string; fromToolRoundId: string | null }`（跨轮使用 `{ boundary: "turn"; messageId: string | null }`）和 `compactedToolRounds` / `keptToolRounds`。
    - 持久化与管理入口：`TaskPersistence.insertCompactCheckpoint` / `listCompactCheckpoints`、`TaskManager.compactCheckpoints` / `latestCompactCheckpoint` / `latestCompact` / `toolCalls`；`TaskManager.transcript(taskId)` 已按 `afterToolRoundId` → `afterMessageId` → `createdAt` 将 `compact-checkpoint` 内联插入消息流真实过程位置。
  - **上下文组装与压缩器入口**：
    - 浏览器安全上下文组装（`packages/agent-core/src/context/checkpoint-context.ts`，从 `@codexlike/agent-core` 导出）：`assembleCheckpointModelContext`、`sliceRetainedMessagesFromCheckpoint`、`composeCheckpointModelPayload`、`formatLiveContextSnapshot`（接收工作计划含 `resolveFullToolArguments` 快照解析、存活终端、活跃目标与最新判定、未实施 `<proposed_plan>`）、`formatTurnToolTrajectory`、`estimateAssembledHistoryTokens`、`groupMessageExchanges`、`summarizeToolCallArguments`。
    - Node 压缩器（`packages/agent-core/src/task/compact.ts`）：`prepareCompactHistory`（预算自适应降级 `keepRounds`）、`compactHistory`（四栏结构化摘要、窗口动态 `computeCompactMaxOutputTokens` 与单次优先 `buildCompactBatches`、Unicode 安全超长切片、返回带 `checkpoint` 的 `CompactResult`）；`AgentTask.sendMessage` 已沿最新检查点组装上下文，`AgentTask.compact` 已支持 `focus` 与 `signal`（中断零假消息污染）。
  - **UI / 事件 / `data-testid`**：
    - `TaskEvent` 已包含 `{ type: "compact-checkpoint"; checkpoint }`，`packages/ui/src/lib/task-view.ts` 已在 `initialTranscript` 与 `applyTaskEvent` 中处理 `compact-checkpoint`（`turnId` 优先取 `checkpoint.turnId`，回合中途自动检查点可直接归属当前回合），`packages/ui/src/lib/turn-view.ts` 对 `"compact-checkpoint"` 返回不可隐藏。
    - 检查点卡片 `data-testid`：`compact-checkpoint`（`data-checkpoint-id`、`data-trigger="manual"|"auto"`）、`compact-checkpoint-toggle`、`compact-checkpoint-trigger`（`auto` 渲染「自动压缩」、`manual` 渲染「手动压缩」）、`compact-checkpoint-scope`、`compact-checkpoint-tokens`、`compact-checkpoint-content`、`compact-checkpoint-focus`。
  - **旧归档兼容与 Plan Mode 注意事项**：
    - 存量只读归档路径（`compact_records`、`messages(compacted = 1)`、`role = 'compact-summary'`、`CompactSummaryBlock` / `CompactedOriginals`）仅在无新检查点或读老任务时生效，自动压缩同样只追加 `compact_checkpoints`，绝不改标或删除原消息/工具调用记录。
    - 回合内或跨轮自动压缩后，若任务仍有未实施的 `<proposed_plan>`，请继续经 `formatLiveContextSnapshot` 保留完整方案且不将 `compact-checkpoint` 视为覆盖 `proposalMessages` 的新消息。
- 2026-12-08（票 `02` 衔接交付，`context-compaction-02` @ `010aba0`）：
  - **统一上下文用量 API 与低开销跟踪器（`@codexlike/agent-core`，浏览器安全模块 `packages/agent-core/src/context/context-usage.ts`）**：
    - 类型：`ContextUsageSource`（`"calibrated" | "estimated"`）、`ContextUsageLevel`（`"normal" | "approaching" | "high"`）、`ContextUsageAnchor`、`ContextUsageSnapshot`、`ComputeContextUsageInput`、`ContextUsageTracker`。
    - 纯函数与工厂：`createContextUsageTracker()`、`computeContextUsage()`、`estimateToolsSchemaTokens()`、`buildOverheadSignature()`、`estimateModelMessageTokens()`、`estimateModelMessagesTokens()`、`normalizeContextWindowTokens()`、`normalizeAutoCompactThresholdPercent()`、`resolveAutoCompactThresholdTokens()`、`shouldTriggerAutoCompact(usageTokens, contextWindowTokens, { enabled, thresholdPercent })`、`classifyContextUsageLevel()`。
    - `AgentTask`（`packages/agent-core/src/task/agent-task.ts`）已内置 `contextUsageTracker` 与 `activeTurnContext`（实时跟踪回合内 `pending: ModelMessage[]` 与 `turnOverhead`），每次主 `streamText` 返回有效正整数 `usage.inputTokens` 时自动校准锚点，并对外暴露同步低开销方法 `AgentTask.contextUsage(options?)` 与 `TaskManager.contextUsage(taskId, options?)`；`compactHistory`（`packages/agent-core/src/task/compact.ts`）已支持 `overheadTokens` 与 `contextTokensBefore` 参数，落盘检查点后请调用 `contextUsageTracker.reset()` 使旧锚点失效。
    - 提示：第一级工具输出存根折叠导致 `messagesTokens` 下降时，`computeContextUsage` 会按 `anchor.inputTokens / anchor.baselineEstimatedTokens` 自动平滑缩放校准后的用量，可直接用 `shouldTriggerAutoCompact` 判断是否已回落到安全恢复线以下。
  - **执行设置常量与低开销 resolver（无 IPC 往返）**：
    - 常量（`@codexlike/agent-core`）：`DEFAULT_AUTO_COMPACT_ENABLED`（`true`）、`DEFAULT_AUTO_COMPACT_THRESHOLD_PERCENT`（`80`）、`AUTO_COMPACT_THRESHOLD_PERCENT_MIN`（`50`）、`AUTO_COMPACT_THRESHOLD_PERCENT_MAX`（`95`）。
    - `CreateAgentTaskOptions` & `CreateTaskManagerOptions` 已新增同步 resolver：`autoCompactEnabled?: () => boolean`、`autoCompactThresholdPercent?: () => number`，并在 `packages/desktop/src/bootstrap.ts` 直接绑定到主进程内存缓存 `agentSettings.autoCompactEnabled` 与 `agentSettings.contextWarningThresholdPercent`；主任务跨轮边界与单回合工具循环可直接同步读取，无需跨 IPC。
  - **IPC / 状态 / 告警与 UI 锚点**：
    - `TaskStatusInfo`（`packages/desktop/src/tasks/status.ts`）已含 `contextUsage?: ContextUsageSnapshot` 及 `compacted.trigger?: "manual" | "auto"`；`WorkspacePage.tsx` 监听到 `compact-checkpoint` 或 `compact-finished`（`outcome === "completed"`）时自动以 `{ postCompact: true }` 刷新上下文用量指示器与高水位告警 toast（仅关闭自动压缩达水位或压缩后仍 `> threshold` 时提示）。
    - 设置页与输入框工具栏 `data-testid`：`execution-auto-compact-toggle`（`id="setting-execution-auto-compact"`）、`execution-context-warning-input`（`id="setting-execution-context-warning"`）、`composer-context-usage`（带 `data-level` / `data-percent`）、`composer-context-usage-popover`、`composer-context-usage-detail`、`composer-context-usage-autocompact`、`composer-compact-button`、`composer-compact-disabled-reason`。

- 2026-12-08：实现完成（`context-compaction-03` 提交 `bbd72ec`）并无冲突合入 `feat/context-compaction`（`6928caf`）。已全量通过 `pnpm build`、`check:adr`、`check:e2e-locators`、`check:e2e-scripts`、`lint`、`typecheck`、`test` 及 Electron E2E（`compact`、`process-segments`，退出码均为 0），并已向票 04 / 05 追加衔接说明。
