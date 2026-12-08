# 04: 子代理长工具循环静默两级自动减负与用量记账

**What to build:** **子代理**在执行大范围搜索、调查或代码修改的长工具循环时，复用同一套单回合两级自动上下文减负引擎：按子代理自身实际解析模型的上下文窗口配置跟踪**上下文用量**，在触及自动压缩水位时静默执行较早工具大输出快照存根折叠与内部结构化交接压缩（保留子代理委派说明、子代理自身当前**工作计划**快照与最近完整配对的工具轮次，摘要请求故障时同样回退确定性瘦身不断流）。压缩消耗准确记入所属任务的子代理**任务用量**，已落库的**子代理记录**（右栏检视与导出所用的逐轮消息与工具调用）全程完整保留不删减，且不在主任务**消息流**产生检查点卡片。

**Blocked by:** 03: 主任务跨轮与单回合两级自动上下文压缩

**Status:** done

依据：父规格 `spec.md` 的 User Stories 21、26、27；ADR 0021、ADR 0023、ADR 0029、ADR 0047。实施前先读父目录 `spec.md`、`notes.md` 及票 `02`、`03` 写入本票的衔接 Comments。本票与票 `05` 互不阻塞，可并行实施。

- [x] 子代理工具循环按其实际选用模型（全局配置的具体子代理模型，或跟随主任务当前模型）解析对应的 `contextWindowTokens`，并读取执行设置的自动压缩开关与触发水位；自动压缩关闭时不触发。
- [x] 子代理在长工具循环触线时复用两级自动减负引擎：第一级将较早工具轮次大输出折叠为携带子代理可见**工具结果快照** `ref` 的紧凑存根（子代理仍可通过 `read_tool_result` 补读自身快照）；仍超水位时执行第二级内部结构化交接摘要，确定性保留原始委派说明、子代理自身最新**工作计划**步骤状态以及最近完整配对的工具轮次，并带推进冷却防死循环。
- [x] 子代理内部摘要请求若遇模型故障（非用户中断），同样自动回退确定性紧急瘦身以保住委派任务继续产出最终报告；主任务中断信号触发时子代理正在进行的内部压缩随委派一并立即中止。
- [x] 账目与留痕隔离：子代理内部摘要调用产生的真实输入/输出 token 准确累加到所属任务的子代理**任务用量**份额（`subagentInputTokens` / `subagentOutputTokens`）；子代理持久化的逐轮正文、思考与工具调用（**子代理记录**，ADR 0021）完整保留零删减；不向主任务压缩检查点表写入记录，也不向主任务消息流推送压缩检查点卡片。
- [x] 通过子代理多轮长输出脚本化集成测试验证：独立模型窗口解析、第一级快照存根折叠与补读、第二级内部摘要后请求体携带委派说明与子代理工作计划且剔除早期原始工具输出、摘要故障降级、子代理任务用量记账以及子代理记录零丢失；全部检查直接运行退出码为 0。

## 衔接要求

若调整了任何共享减负模块参数签名，须保持对主任务既有测试零破坏，并在本票 `## Comments` 记录实际验证命令与退出码。

## Comments

- 2026-12-08：用户已确认规格与五票拆分；票 `03` 完成后可与票 `05` 并行实施。
- 2026-12-08（票 `02` 衔接交付，`context-compaction-02` @ `010aba0`）：
  - **子代理可直接复用的上下文用量跟踪与触发判断入口（`@codexlike/agent-core` / `packages/agent-core/src/context/context-usage.ts`）**：
    - 轻量跟踪器：`createContextUsageTracker()`（零 IO，仅追踪该子代理自身主 `streamText` 返回的 `inputTokens` 锚点，子代理内部摘要请求绝不调用 `calibrate`，只走 `settleTaskUsage(..., "subagent")` 入账）。
    - 估算与触发函数：`estimateToolsSchemaTokens()`、`buildOverheadSignature()`、`estimateModelMessagesTokens()`、`shouldTriggerAutoCompact(usageTokens, contextWindowTokens, { enabled, thresholdPercent })`、`resolveAutoCompactThresholdTokens()`。
  - **子代理执行设置 resolver（已透传就绪，无 IPC 往返）**：
    - `SubagentsConfig`（`packages/agent-core/src/task/subagent.ts`）已新增 `autoCompactEnabled?: () => boolean` 与 `autoCompactThresholdPercent?: () => number`，并在 `packages/desktop/src/bootstrap.ts` 直接绑定到 `agentSettings.autoCompactEnabled` 与 `agentSettings.contextWarningThresholdPercent`；缺省回退 `DEFAULT_AUTO_COMPACT_ENABLED`（`true`）与 `DEFAULT_AUTO_COMPACT_THRESHOLD_PERCENT`（`80`）。
  - **设置页 / 输入框 `data-testid` 备忘**：`execution-auto-compact-toggle`、`execution-context-warning-input`、`composer-context-usage`、`composer-context-usage-popover`、`composer-compact-button`。
- 2026-12-08（票 `03` 衔接交付，`context-compaction-03` @ `bbd72ec`）：
  - **单回合两级自动减负深模块（`@codexlike/agent-core/node`，`packages/agent-core/src/task/turn-auto-compact.ts`，与主任务 SQLite 持久表完全解耦）**：
    - 核心控制器工厂：`createTurnAutoCompactController(options)` → 返回 `TurnAutoCompactController`（含 `relieveMidTurn(input)`、`recordTier2Attempt(roundNumber, tokensAfter)`、`resetCooldown()`）。
    - 结构化回合上下文：`TurnContextState`（`{ prefixMessages, triggerMessage, toolRounds, priorSummary? }`）、`TurnToolRound`（原子绑定 `toolRoundId`、`assistantMessages`、`toolMessage`、`calls: TurnToolRoundCallMeta[]`，结构性保证 `tool-call` / `tool-result` 100% 配对不断裂）、`flattenTurnMessages(state)`。
    - 可复用纯函数与错误类：`foldToolRoundOutputs`、`buildFoldedToolResultStub`（保 `read_tool_result` 的 `ref`、无快照绝不编造 `ref`、剥离旧图片二进制留路径说明）、`selectRetainedToolRounds`、`formatTurnToolRoundsForCompactor`、`composeAutoCompactSummaryPayload`、`deterministicEmergencySlim`、`ContextOverflowError`；默认常量 `DEFAULT_TIER1_KEEP_RECENT_TOOL_ROUNDS`（3）、`DEFAULT_TIER1_STUB_MIN_BYTES`（512）、`DEFAULT_TIER2_KEEP_RECENT_TOOL_ROUNDS`（2）、`DEFAULT_SAFE_RECOVERY_MARGIN_PERCENT`（10）、`DEFAULT_TIER2_COOLDOWN_ROUNDS`（3）、`DEFAULT_TIER2_COOLDOWN_DELTA_RATIO`（0.15）。
    - 共享结构化摘要生成器（`packages/agent-core/src/task/compact.ts`）：`generateStructuredCompactSummary`（按模型窗口动态缩放输出/分块、保留 `AbortError` 不包装、经 `onUsage` 回调入账）。
  - **子代理直接复用接入指南**：
    - 在 `subagent.ts` 的 `runSubagent` 中维护 `TurnContextState`（`triggerMessage = { role: "user", content: entry.task }`）与 `createContextUsageTracker()`，每轮 `streamText` 用 `resolveContextWindowOf(profile, model)` 解析子代理自身窗口并构造 `createTurnAutoCompactController({ contextWindowTokens, model: () => modelFor(profile, { model }), maxRetries: modelMaxRetries, signal, onUsage: (usage) => settleTaskUsage(usage, (delta) => port.persistence.addTaskUsage(port.taskId, delta), "subagent") })`。
    - 静默调用 `relieveMidTurn` 时：传入 `getLiveSnapshotText`（仅输出子代理自身最新 `update_plan` 步骤，绝不混入主任务终端/计划），**省略** `onPhaseStart` / `onPhaseEnd` / `onCommitTier2` 即可做到完全静默、零主任务检查点落库、零主任务消息流卡片与零通知；`subagent_messages` / `subagent_tool_calls` 原样保留，仅更新子代理内存 `TurnContextState`。
    - 注意：子代理内部摘要请求通过 `onUsage` 记入 `"subagent"` 桶，绝不对 `contextUsageTracker` 调用 `calibrate`；发生 `ContextOverflowError` 或非中断失败由 `relieveMidTurn` 自动走确定性紧急瘦身兜底。
- 2026-12-08（票 `04` 实现完成，`context-compaction-04` @ `94ee4b3`）：
  - 未修改 `turn-auto-compact.ts` 任何共享函数签名，对主任务既有逻辑零破坏；`subagent.ts` 复用 `createTurnAutoCompactController` 与 `createContextUsageTracker` 完成子代理静默两级自动减负、自身完整 `update_plan` 现场保留、`subagent` 账目入账与记录隔离；`agent-task.ts` 为 `subagents` 补齐 `autoCompactEnabled` / `autoCompactThresholdPercent` 缺省继承回退。
  - 验证命令与退出码（均在 `.worktrees/context-compaction-04` 直接运行，无管道）：
    - `pnpm build` -> `0`
    - `pnpm check:adr` -> `0`
    - `pnpm check:e2e-locators` -> `0`
    - `pnpm check:e2e-scripts` -> `0`
    - `pnpm lint` -> `0`
    - `pnpm typecheck` -> `0`
    - `pnpm test` -> `0`（含新增 `packages/agent-core/tests/task/subagent-auto-compact.test.ts` 6 个脚本化多轮集成测试）
    - `pnpm --filter @codexlike/desktop run test:e2e:subagents` -> `0`（`pnpm build` 之后实跑通过）

- 2026-12-08：实现完成（`context-compaction-04` 提交 `94ee4b3`）并无冲突合入 `feat/context-compaction`（`d1c4c16`）。
