# 05: 目标模式运行期自动压缩、完成判定检查点衔接与全链路 E2E 验收

**What to build:** **目标模式**在跨轮自主续跑与单轮工具执行期间全面启用自动压缩（暂停态与终态照常支持手动 `/compact`，活跃**目标**及最近一次判定结论并入检查点活跃现场快照），并将每轮回合结束后的**完成判定**改造为与主模型同口径读取「目标原文 + 最新**压缩检查点**摘要（若有）+ 保留起点之后的消息历史与有界工具证据」，彻底解决长目标多轮迭代后完成判定请求自身爆窗失败的问题。同时完成重构后上下文压缩功能的全套 Electron 桌面端 E2E 验收（覆盖手动 `/compact <要求>` 与输入框工具栏一键压缩、非破坏性消息流与侧栏搜索保留、跨轮与单回合自动压缩、以及目标模式运行期自动压缩与重启恢复零重放）。

**Blocked by:** 03: 主任务跨轮与单回合两级自动上下文压缩

**Status:** done

依据：父规格 `spec.md` 的 User Stories 1–6、8、12–16、18–20、23、28；ADR 0035、ADR 0047。实施前先读父目录 `spec.md`、`notes.md` 及票 `01`、`02`、`03` 写入本票的衔接 Comments。本票与票 `04` 互不阻塞，可并行实施。

- [x] **目标模式**运行期自动压缩贯通：目标激活跨轮续跑（发起**续跑指令**前及单轮工具循环内）正常按自动压缩开关与触发水位自动生成压缩检查点；检查点的宿主确定性活跃现场快照包含当前活跃目标原文、迭代状态与最近一次完成判定结论/下一步方向；目标运行中用户在输入框手动提交 `/compact` 维持忙时拦截，但提示文案更新为准确说明「目标进行中会自动压缩上下文，如需手动压缩请先暂停目标」（目标暂停态手动 `/compact` 照常可用）。
- [x] **完成判定**窗口化读取：判定提示词组装在任务存在压缩检查点时，改为注入目标原文、最新压缩检查点的结构化交接摘要（标明为此前已执行阶段归纳）以及该检查点保留起点之后的完整消息（含续跑指令）与有界工具证据，不再把检查点之前的早期原始轮次与旧工具输出全量塞入判定请求；无检查点时保持原有完整读取语义；目标 token 预算对账照常计入自动压缩与判定的真实任务用量。
- [x] 补齐目标模式自动压缩与完成判定窗口化的 Agent Core 集成测试：验证多轮续跑触发自动压缩后，主模型续跑请求与完成判定请求均只携带最新检查点及后续证据（旧轮次原文不再进入判定请求），且关键阶段成果仍能使目标正常判定通过。
- [x] 全仓 `pnpm build` 后实跑并扩展 Electron 全栈 E2E（压缩 E2E 与目标模式相关 E2E）：端到端验证输入框工具栏上下文用量指示与一键手动压缩、手动 `/compact <重点保留说明>`、消息流完整保留检查点上方全部历史轮次与工具卡并内联展开检查点摘要、侧栏搜索命中检查点前早期消息、停止取消零假消息污染与退出屏障/重启零重放、低窗口配置下跨轮/单回合自动压缩触发及目标模式跨轮自动压缩后完成判定通过。
- [x] 运行定位器与脚本一致性检查（`pnpm check:e2e-locators`、`pnpm check:e2e-scripts`、`pnpm check:adr`）及类型检查、lint、测试，全部直接运行退出码为 0，并将实跑命令、退出码与结果明细记入本票 `## Comments`。

## 衔接要求

若新增独立 E2E 场景脚本，须按仓库规范同步接入 `package.json` 对应脚本与 `test:e2e:all` 清单以确保 `pnpm check:e2e-scripts` 通过。

## Comments

- 2026-12-08：用户已确认规格与五票拆分；票 `03` 完成后可与票 `04` 并行实施。
- 2026-12-08（票 `02` 衔接交付，`context-compaction-02` @ `010aba0`）：
  - **统一上下文用量与账目隔离**：
    - `TaskManager.verifyGoal` 的完成判定请求仅走 `settleTaskUsage(..., "main")` 计入只增不减的**任务用量**（目标预算对账照常计入），绝不覆盖 `AgentTask` 的主执行上下文用量锚点（已由 `packages/agent-core/tests/context/context-usage.test.ts` 回归锁定）。
    - `TaskManager.contextUsage(taskId, options?)` 与 `AgentTask.contextUsage(options?)` 提供单一口径 `ContextUsageSnapshot`；`CreateTaskManagerOptions` / `CreateAgentTaskOptions` 已具备低开销同步 resolver `autoCompactEnabled?: () => boolean` 与 `autoCompactThresholdPercent?: () => number`（`bootstrap.ts` 已绑定到 `agentSettings` 内存缓存）。
  - **`/status` 与告警联动契约**：
    - `TaskStatusInfo`（`packages/desktop/src/tasks/status.ts`）已包含 `contextUsage?: ContextUsageSnapshot` 与 `compacted.trigger?: "manual" | "auto"`；`formatTaskStatus` 展示单一口径上下文用量（含占比与「真实输入校准 / 全量估算」来源）及最近压缩触发方式（`自动压缩` / `手动压缩`）与 `上下文用量 前 → 后 tokens`；`packages/desktop/e2e/compact.mjs` 已同步该 `/status` 断言并加入输入框容量指示器验收。
    - `evaluateContextWarning` / `contextWarningMessage` 仅在关闭自动压缩达水位或压缩后仍 `> threshold` 时弹告警 toast，自动压缩开启正常工作期间静默无冗余提示。
  - **E2E 可用 `data-testid` 清单**：
    - 设置页执行分区：`execution-auto-compact-toggle`（`id="setting-execution-auto-compact"`）、`execution-context-warning-input`（`id="setting-execution-context-warning"`）、`execution-settings-save`、`execution-settings-message`。
    - 输入框工具栏上下文用量指示与一键压缩：`composer-context-usage`（`data-level="normal"|"approaching"|"high"`、`data-percent`）、`composer-context-usage-popover`、`composer-context-usage-detail`、`composer-context-usage-autocompact`、`composer-compact-button`、`composer-compact-disabled-reason`（目标进行中该按钮已禁用并提示先暂停目标）。
- 2026-12-08（票 `03` 衔接交付，`context-compaction-03` @ `bbd72ec`）：
  - **目标模式跨轮与回合内自动压缩已就绪（直接复用）**：
    - `AgentTask.sendMessage`（`packages/agent-core/src/task/agent-task.ts`）已对普通用户回合与 `goalContinuation: true` 续跑回合统一启用跨轮自动压缩与单回合两级自动减负（由 `packages/agent-core/tests/task/auto-compact.test.ts` 回归锁定：续跑轮达水位自动生成跨轮检查点并保留续跑指令与活跃目标现场快照）。
    - `packages/ui/src/lib/task-view.ts` 中的 `compactCheckpointSegmentOf` 已兼容 `goal-continuation` 回合的回合内检查点（`checkpoint.turnId` 找不到对应 `user` 段时自动回退 `deriveTurnId`，确保回合内自动检查点稳稳落位在目标轮次过程段内不拆轮），`applyTaskEvent` 对跨轮自动检查点按 `afterMessageId` 原位插入上下两轮之间。
    - 复用符号：`packages/agent-core/src/task/turn-auto-compact.ts`（`createTurnAutoCompactController`、`deterministicEmergencySlim`、`ContextOverflowError` 等，自 `@codexlike/agent-core/node` 导出）与 `packages/agent-core/src/task/compact.ts`（`generateStructuredCompactSummary`、`formatPriorHistoryForCompactor`）。
  - **自动压缩运行期阶段事件与宿主活动态**：
    - `TaskEvent`（`packages/agent-core/src/task/types.ts`）新增 `{ type: "auto-compact-start"; phase: "cross-turn" | "intra-turn" }` 与 `{ type: "auto-compact-end"; phase: "cross-turn" | "intra-turn"; outcome: "checkpoint" | "fallback" | "skipped" | "aborted" }`；落盘检查点沿用 `{ type: "compact-checkpoint"; checkpoint }`。
    - `TaskActivity`（`packages/desktop/src/shared/ipc.ts`）新增 `autoCompacting?: boolean`（由 `live-tasks.ts` 随 `auto-compact-start` 置 `true`、随 `auto-compact-end` / 终态 / `stop()` 清除；不触发 ADR 0043 系统后台任务通知）。
  - **E2E 新增/更新 `data-testid` 锚点**：
    - 底部运行状态指示：`data-testid="running-indicator"`（新增 `data-phase="auto-compacting" | "running"` 属性）、`data-testid="running-label"`（自动压缩阶段文案为 `正在自动压缩上下文…`，其余为 `运行中`）、`data-testid="running-elapsed"`（跨自动压缩连续计时不重置）。
    - 内联自动检查点卡片（复用票 `01` 定位器）：`compact-checkpoint`（`data-trigger="auto"`、`data-checkpoint-id`）、`compact-checkpoint-toggle`、`compact-checkpoint-trigger`（「自动压缩」）、`compact-checkpoint-scope`（跨轮显示「已归纳 N 条消息 · 保留最近 K 轮」，回合内显示「回合内压缩 · 归纳 N 轮工具」）、`compact-checkpoint-tokens`、`compact-checkpoint-content`。
- 2026-12-08（票 `05` 实施交付，`context-compaction-05` @ `be352cc`，功能提交 `7b48ace` + 已合入最新 `feat/context-compaction` @ `d1c4c16`）：
  - **核心改动**：
    - 窗口化完成判定：`packages/agent-core/src/goal/verifier.ts`（`buildGoalVerificationPrompt` 新增 `latestCheckpoint` 与 `liveSnapshotText` 支持，存在检查点时注入目标原文 + 标明「此前已执行阶段的历史归纳」的最新检查点结构化摘要 + `retainedFrom` 之后的消息与有界工具证据，覆盖跨轮 `boundary: "turn"` 与回合内 `boundary: "intra-turn"` 两种锚点；无检查点保持完整历史读取语义）与 `packages/agent-core/src/task/manager.ts`（`requestVerification` 透传最新检查点与活跃现场快照）。
    - 目标进行中 `/compact` 文案对齐：`packages/ui/src/lib/slash-command-actions.ts`（`busyCommandFeedback`）、`packages/ui/src/pages/WorkspacePage.tsx`（输入框工具栏禁用原因）、`packages/desktop/src/tasks/task-ipc.ts`（`IPC.tasks.compact` 拒绝文案）统一更新为「目标进行中会自动压缩上下文，如需手动压缩请先暂停目标」；同步覆盖 `paused` / `unmet` / `budget-limited` / `completed` 态下手动 `/compact` 照常可用。
    - E2E Stub 分流防碰撞：`packages/desktop/e2e/goal-stub.mjs`（`isGoalVerificationRequest` 仅在无非空 `tools` 且 `system` 含判定标记时分流判定线，显式排除含「对话历史压缩器」的无工具压缩摘要请求，防止目标模式自动压缩被误路由到判定线）。
    - 测试与全栈 E2E：新增 `packages/agent-core/tests/task/goal-auto-compact.test.ts`（3 用例）、`packages/desktop/tests/tasks/goal-auto-compact-ipc.test.ts`（2 用例）、`packages/desktop/e2e/auto-compact.mjs`（并已接入根与 desktop `package.json` 的 `test:e2e:auto-compact` 及 `test:e2e:all`），扩展 `packages/desktop/e2e/compact.mjs`（增加第 1 轮真实 `read_file` 工具卡非破坏性保留与输入框工具栏一键手动压缩端到端点击）及同步 `goal-controls.mjs`、`goal-stub.test.ts`、`goal-controls-ipc.test.ts`、`slash-command-actions.test.ts`、`workspace-goal-ui.test.tsx`。
  - **实跑命令与退出码**（全部直接运行于 `.worktrees/context-compaction-05`，未接管道）：
    - `pnpm build` → exit `0`
    - `pnpm check:adr` → exit `0`（编号 47 篇无重复，全部引用有落盘）
    - `pnpm check:e2e-locators` → exit `0`（69 个场景文件 + 6 豁免无根级裸定位）
    - `pnpm check:e2e-scripts` → exit `0`（70 个 E2E 场景脚本、根/桌面代理与 `test:e2e:all` 对齐）
    - `pnpm lint` → exit `0`（0 errors, 10 existing warnings）
    - `pnpm typecheck` → exit `0`
    - `pnpm test` → exit `0`（全仓 `agent-core` + `desktop` + `ui` 全部通过，含新增 3+2 个目标自动压缩集成测试与 `ui` 85 文件 1007 用例）
    - `pnpm --filter @codexlike/desktop run test:e2e:compact` → exit `0`
    - `pnpm --filter @codexlike/desktop run test:e2e:auto-compact` → exit `0`
    - `pnpm --filter @codexlike/desktop run test:e2e:goal-stub` → exit `0`
    - `pnpm --filter @codexlike/desktop run test:e2e:goal` → exit `0`
    - `pnpm --filter @codexlike/desktop run test:e2e:goal-continuation` → exit `0`
    - `pnpm --filter @codexlike/desktop run test:e2e:goal-controls` → exit `0`
    - `pnpm --filter @codexlike/desktop run test:e2e:goal-budget` → exit `0`
    - `pnpm --filter @codexlike/desktop run test:e2e:goal-evidence` → exit `0`
    - `pnpm --filter @codexlike/desktop run test:e2e:goal-restart` → exit `0`
    - 合入最新 `feat/context-compaction`（`d1c4c16`，含票 04）后复跑：`pnpm build` + `vitest run tests/task/goal-auto-compact.test.ts tests/task/subagent-auto-compact.test.ts tests/task/auto-compact.test.ts`（17/17）+ `test:e2e:auto-compact` + `test:e2e:compact` → 全部 exit `0`。

- 2026-12-08：已无冲突合入 `feat/context-compaction`（`d87ec9d`）。
