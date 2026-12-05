# 探索笔记：tool-round-grouping

## 验收基线（2026-12-05，恢复视图）

数据源：`~/.codexlike/task-workbench.db`，样本取 6 个多步任务（`users >= 2 && tools >= 20`，按工具数降序），共 23 轮。统计方式：直接调用 `task-view.initialTranscript` + `turn-view.groupTurns` / `groupConsecutiveTools` / `foldTerminalReads`，按当前渲染规则数过程行。

| 指标           | 数值                                                                                       |
| -------------- | ------------------------------------------------------------------------------------------ |
| 原始过程段     | 1402                                                                                       |
| 其中 tool-call | 1350（96.3%）                                                                              |
| 其中 thinking  | 21（1.5%）                                                                                 |
| 折叠后过程行   | 502                                                                                        |
| 行/轮          | 均值 21.8，中位 11，p90 43，max 125                                                        |
| 最大任务       | `$ask-matt 新增永久删除任务…`：6 轮、237 行、842 次工具调用                                |
| 工具大头       | `run_terminal_command` 单卡 91 + 组 78；`read_file` 62；`apply_patch` 60；`update_plan` 25 |

注意：恢复视图只保留每轮终态消息的 reasoning，中间步骤的 thinking 只存在于运行期，因此上表低估实时视图的 thinking 行数；工具卡数量实时/恢复一致。

## 关键符号与验证提示

- 工具轮次生成点：`agent-task` 的工具循环（`while (true)` 内 `round += 1`），每次 `streamText` 产出一批 `toolCalls` 后逐个执行。用 `rg -n "round \\+= 1|toolCalls.push" packages/agent-core/src/task/agent-task.ts` 定位。
- 事件与记录类型：`ToolCallRecord`、`TaskEvent` 的 `tool-call` / `tool-result`、`TranscriptItem`。用 `rg -n "interface ToolCallRecord|type: \"tool-call\"" packages/agent-core/src` 定位。
- 持久化：`tool_calls` 表建表与迁移、`insertToolCall`、`listToolCalls`、`toToolCallRecord`。用 `rg -n "tool_calls|insertToolCall|listToolCalls" packages/agent-core/src/task/persistence.ts` 定位。
- UI 段与恢复：`task-view.initialTranscript`、`messageSegments`、`applyTaskEvent` 的 `tool-call` / `tool-result` 分支、`ToolCallSegment`。用 `rg -n "ToolCallSegment|initialTranscript|case \"tool-call\"" packages/ui/src/lib/task-view.ts` 定位。
- 分组：`turn-view.groupTurns`、`groupConsecutiveTools`、`foldTerminalReads`、`ToolSequenceItem`。用 `rg -n "groupConsecutiveTools|foldTerminalReads|ToolSequenceItem" packages/ui/src/lib/turn-view.ts` 定位。
- 渲染：`MessageStream` 的段分派、`ToolCallCard`、开合记忆 `useCollapseState`。用 `rg -n "groupConsecutiveTools|foldTerminalReads|ToolCallCard|useCollapseState" packages/ui/src/components` 定位。
- 既有测试：`agent-task-tool-rounds.test.ts`（MockLanguageModelV4 驱动工具轮次）、`turn-view.test.ts`（分组纯函数）、`task-view.test.ts`（恢复）、`message-rendering-ui.test.tsx`（渲染）、`packages/desktop/e2e/process-segments.mjs`（过程段 e2e）。

## 现状约束

- `ToolCallRecord` 与 `tool_calls` 表目前没有轮次/响应 id；`assistantMessageId` 是整轮共用，不能拿来分工具轮次。按轮聚合必须先加字段。
- 工具卡默认单行收起（ADR 0036），运行中也一样；成组层叠加在其上，不改单卡默认行为。
- `terminal_read` 已按轮按会话折成锚点（ADR 0033），且会跨思考段聚合；新增按轮分组时，必须先折锚点再成组，锚点作为组边界。
- `update_plan` 每次更新独立一行，不参与同类分组（ADR 0016 / 0034）；按轮分组同样排除。
- 子代理段是单行标记（ADR 0020），交互问答是独立面板，二者都应打断工具组。
- 失败卡当前默认单行、摘要显示短原因（ADR 0036）；本特性要求失败卡不进入组、永远单列。
- 恢复视图中工具段只有 `startedAt = createdAt`、没有 `endedAt`（落库没有结束时刻），因此组头用时会自然缺失；不要为此新增持久化字段，除非另立决策。
- 旧任务没有 `tool_round_id`，按约定回退现有同类相邻分组；历史任务的过程行数不会因本特性下降，验收必须用新跑任务。

## 验证命令

- agent-core 构建：`pnpm --filter @codexlike/agent-core run build`
- 相关单测：`pnpm --filter @codexlike/agent-core exec vitest run tests/task/agent-task-tool-rounds.test.ts`
- UI 相关单测：`pnpm --filter @codexlike/ui exec vitest run tests/turn-view.test.ts tests/task-view.test.ts tests/message-rendering-ui.test.tsx`
- e2e（改 UI 交互面后必跑）：`pnpm --filter @codexlike/desktop run test:e2e` 或按场景跑 process-segments；开发目录模式会加载 `dist/main.cjs`，主进程源码改动后先重建。
- 统计复测：复用本特性的临时脚本（置于 `.scratch/tool-round-grouping/`），对新跑任务分别按旧/新规则计算过程行数，记录 A/B 降幅。

## 已知风险

- 轮次编号在「失败卡切组」时会重复（同一工具轮次的前后两段）；这是预期行为，需在 e2e 断言里允许。
- 运行中的轮次可能长时间逐卡显示（例如最后一个工具跑很久），观感上暂不降噪；这是为了保留实时反馈而接受的取舍。
- 组头点击与组内卡点击存在事件冒泡风险，渲染缝必须覆盖「展开内层卡不收起组」。
- 旧数据与有 id 数据混合的轮次：空 id 卡不得并入有 id 组，两者互为边界；测试要覆盖。
