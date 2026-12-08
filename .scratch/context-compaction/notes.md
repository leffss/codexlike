# Context Compaction 探索笔记（ADR 0047）

> 适用范围：`.scratch/context-compaction/spec.md`、`issues/01..05`、`docs/adr/0047-non-destructive-compact-checkpoints-and-auto-compaction.md`。
> 定位约定（遵循 `docs/agents/issue-tracker.md`）：全部引用采用 **精确文件路径 + 符号名（函数 / 接口 / SQLite 表与列 / 组件 / `data-testid`）+ 可验证 `grep` 锚点**，不写易漂移的行号。

---

## 0. 包边界与导出纪律（跨票必守）

- `packages/agent-core/src/index.ts`：**浏览器安全根入口**（`packages/ui` 直接 `import ... from "@codexlike/agent-core"`）。严禁在此入口传递依赖 `node:sqlite`、`node:fs`、`node:child_process` 等 Node 内置模块。纯类型、领域常量、token 估算、上下文预算计算、斜杠命令元数据、`<proposed_plan>` 解析均从此处导出。
  - 架构守护测试：`packages/agent-core/tests/architecture.test.ts`、`packages/ui/tests/architecture.test.ts`。
- `packages/agent-core/src/node.ts`：**Node 宿主入口**（`packages/desktop` 使用 `@codexlike/agent-core/node`），导出 `createSqliteTaskStore`、`createAgentTask`、`createTaskManager`、`TaskPersistence` 等运行时符号。
- `packages/desktop/src/shared/ipc.ts` + `packages/desktop/src/preload.ts` + `packages/ui/src/dev/browser-stub.ts`：**三处契约同步面**。凡在 `IPC` 表新增通道，必须同步补齐 `preload.ts` 与 `browser-stub.ts`（`packages/ui/tests/browser-stub.test.ts` 会对命名空间与方法名逐项强校验）。

---

## 1. 持久化与 SQLite（`packages/agent-core`）

### 1.1 `TaskPersistence` 接口与 `createSqliteTaskStore` 实现

- **核心文件**：
  - `packages/agent-core/src/task/types.ts`（持久层记录类型定义）
  - `packages/agent-core/src/task/persistence.ts`（`export interface TaskPersistence`、`export function createSqliteTaskStore(dbPath: string): TaskPersistence`，基于 `node:sqlite` 的 `DatabaseSync`）
  - `packages/desktop/src/bootstrap.ts`（宿主数据库路径 `join(dataDir, WORKBENCH_DB_FILENAME)`，即 `~/.codexlike/task-workbench.db`；单测传 `":memory:"`）
- **注意命名**：代码库中持久层接口名为 `TaskPersistence`（而非 `TaskStore`），工厂函数名为 `createSqliteTaskStore`（grep `export interface TaskPersistence`、`export function createSqliteTaskStore`）。

### 1.2 现有表结构与幂等迁移模式

- **基础 DDL**：`packages/agent-core/src/task/persistence.ts` 中的 `const SCHEMA`（grep `const SCHEMA =`）：
  - `tasks`：任务主表（含 `status`、`collaboration_mode`、`approval_mode`、`archived_at`、以及经迁移补齐的四列累计 token 用量 `main_input_tokens`、`main_output_tokens`、`subagent_input_tokens`、`subagent_output_tokens` 等）。
  - `messages`：`id TEXT PRIMARY KEY, task_id TEXT NOT NULL REFERENCES tasks(id) ON DELETE CASCADE, role TEXT NOT NULL, content TEXT NOT NULL, created_at TEXT NOT NULL`，后经幂等迁移追加列：
    - `compacted INTEGER NOT NULL DEFAULT 0`（旧版破坏性压缩归档标志，索引 `idx_messages_task_compacted ON messages(task_id, compacted, created_at)`）
    - `mentions TEXT`（JSON 序列化的 `FileMention[]`）
    - `reasoning TEXT`
    - `aborted INTEGER NOT NULL DEFAULT 0`
    - `question_answers TEXT`（JSON 序列化的 `SubmittedQuestionAnswers[]`，由 `settleInteraction` 回填到本回合 `user` 消息行）
    - `collaboration_mode TEXT`
    - `duration_ms INTEGER`
  - `compact_records`：
    - 基础列：`id TEXT PRIMARY KEY, task_id TEXT NOT NULL REFERENCES tasks(id) ON DELETE CASCADE, summary TEXT NOT NULL, messages_compacted INTEGER NOT NULL, created_at TEXT NOT NULL`
    - 迁移追加列：`kept_rounds INTEGER`、`history_tokens_before INTEGER`、`history_tokens_after INTEGER`
    - 索引：`idx_compact_records_task ON compact_records(task_id, created_at)`
  - `tool_calls`：`id TEXT PRIMARY KEY, task_id TEXT NOT NULL, tool_name TEXT NOT NULL, arguments TEXT NOT NULL, output TEXT NOT NULL, is_error INTEGER NOT NULL, created_at TEXT NOT NULL`，迁移追加列：`approval_outcome TEXT`、`snapshot_ref TEXT`、`snapshot_total_bytes INTEGER`、`snapshot_total_lines INTEGER`、`result_save_status TEXT`、`duration_ms INTEGER`、`tool_round_id TEXT`。
  - `tool_result_snapshots`（ADR 0036）：`ref TEXT PRIMARY KEY, task_id TEXT NOT NULL, tool_call_id TEXT NOT NULL, executor_id TEXT, tool_name TEXT NOT NULL, arguments TEXT NOT NULL, output TEXT NOT NULL, total_bytes INTEGER NOT NULL, total_lines INTEGER NOT NULL, is_error INTEGER NOT NULL, capture_state TEXT NOT NULL, created_at TEXT NOT NULL`（`executor_id` 主任务为 `NULL`，子代理为 `subagentId`）。
  - 子代理三表（ADR 0021）：`subagents`、`subagent_messages`、`subagent_tool_calls`。
  - 其余关联表：`interactions`、`approvals`、`terminal_sessions`、`goals`、`goal_verifications`、`projects`、`workbench_state`、`removed_creation_requests`。
- **重要事实：库内不存在独立的 `compacted_messages` 表！**
  - 旧版（ADR 0039）归档消息就是 `messages` 表中 `compacted = 1` 的行（grep `archiveMessagesStmt`、`compacted = 1`）。
- **幂等迁移惯例**（grep `PRAGMA table_info`）：
  - 在 `createSqliteTaskStore` 初始化阶段，先 `db.exec(SCHEMA)`，再用 `db.prepare("PRAGMA table_info(<table>)").all()` 检查列名集合，缺失时执行 `ALTER TABLE <table> ADD COLUMN ...` 与 `CREATE INDEX IF NOT EXISTS ...`。
  - 新增压缩检查点存储时，无论扩展 `compact_records`（如增加触发来源 `trigger`/`kind`、双坐标锚点 `retained_from_message_id` / `retained_from_created_at` / `anchor_turn_id` / `anchor_tool_round_id`、活跃现场快照字段等）还是新建 `compact_checkpoints` 表，都必须沿用此幂等迁移模式，且保证旧库中既有的 `compact_records` + `messages(compacted = 1)` + `messages(role = 'compact-summary')` 零迁移报错、原样只读兼容。

### 1.3 旧版破坏性替换与分页读取链路

- **旧版写路径**：`TaskPersistence.replaceHistory(taskId, messages, compact, pruneToolCallsBefore)`（`packages/agent-core/src/task/persistence.ts`，grep `replaceHistory(`）：
  1. `archiveMessagesStmt` 将旧的非 `compact-summary` 活跃消息置为 `compacted = 1`（保留在 `messages` 表供旧卡片懒加载原文）；
  2. `deleteMessagesStmt` 删除剩余 `compacted = 0` 行，重新插入 `[summaryMessage, ...kept]`（`compacted = 0`）；
  3. 插入 `compact_records`；
  4. 若传入 `pruneToolCallsBefore`，执行 `DELETE FROM tool_calls WHERE task_id = ? AND created_at < ?`（**旧版会物理删掉早期 `tool_calls`！新非破坏式检查点严禁再删改 `messages` 或 `tool_calls`**）。
- **旧版分页读路径**：
  - `TaskPersistence.compactedMessages(taskId: string, offset: number): CompactedMessagesPage`（每页 `COMPACTED_MESSAGES_PAGE_SIZE = 10`，按 `WHERE task_id = ? AND compacted = 1 ORDER BY created_at, rowid LIMIT ? OFFSET ?` 查询，并返回 `total`）。
  - 向上透传：`TaskManager.compactedMessages`（`manager.ts`）→ `IPC.tasks.compactedMessages`（`"tasks:compacted-messages"`，`task-ipc.ts`）→ `preload.ts` `tasks.compactedMessages` → `MessageStream.tsx` 中的 `CompactedOriginals` 组件。
  - **兼容要求**：保留 `compactedMessages` 读接口与 UI 旧 `CompactSummaryBlock` 分支不动，即可让历史遗留库中的旧 `compact-summary` 行继续分页展开 `compacted = 1` 原文；新的非破坏式压缩不再置 `compacted = 1`、不再写入破坏性 `compact-summary` 覆盖历史。

### 1.4 单任务删除与项目级联删除（ADR 0040 关键陷阱）

- **位置**：`packages/agent-core/src/task/persistence.ts` 中的 `const TASK_RELATED_TABLES` 与 `deleteTaskRows(taskIds)`（grep `const TASK_RELATED_TABLES`、`function deleteTaskRows`）。
- **关键陷阱**：`createSqliteTaskStore` **未开启 `PRAGMA foreign_keys = ON`**，级联清理完全依赖 `deleteTaskRows` 显式遍历 `TASK_RELATED_TABLES` 执行 `DELETE FROM ${table} WHERE task_id = ?`（`removeTasks` 与 `removeProject` 共用此函数）！
  - 当前 `TASK_RELATED_TABLES` 清单：`messages`、`compact_records`、`tool_calls`、`tool_result_snapshots`、`interactions`、`approvals`、`subagents`、`subagent_messages`、`subagent_tool_calls`、`terminal_sessions`、`goals`、`goal_verifications`。
  - **若新增任何以 `task_id` 关联的 SQLite 表（如 `compact_checkpoints`），必须第一时间加入 `TASK_RELATED_TABLES`**，并在 `packages/agent-core/tests/task/sqlite-store.test.ts` 断言单任务删除与移除项目（连同历史删除）后零孤儿行残留。
- **另一处表枚举检查点**：`packages/agent-core/src/task/manager.ts` 中的 `lastPersistedAt(persistence, taskId)`（grep `function lastPersistedAt`）汇总消息、工具调用、检查点/压缩记录等的最新时间戳用于重启后目标暂停时间落点，若新增独立检查点表需同步纳入。

### 1.5 侧栏任务搜索（`createTaskSearch`）

- **位置**：`packages/agent-core/src/task/search.ts` 中的 `createTaskSearch(db: DatabaseSync)`（grep `export function createTaskSearch`）。
- **现状 SQL**：
  ```sql
  EXISTS (
    SELECT 1 FROM messages m
    WHERE m.task_id = s.id AND m.compacted = 0
      AND instr(lower(m.content), lower(?)) > 0
  )
  ```
- **行为与细微隐患**：
  1. 非破坏式检查点不再把检查点之前的 `messages` 置为 `compacted = 1`，因此检查点之前的早期对话消息天然满足 `m.compacted = 0`，自动恢复可搜索！
  2. **必须核查 `role` 过滤**：`spec.md` §1 明确规定“侧栏任务搜索匹配任务下全部**非错误**对话消息（不再因新压缩排除检查点之前的历史消息）”，而当前 SQL 尚未过滤 `m.role <> 'error'`（且若检查点不写入 `messages` 表或以专门角色存储，要确认搜索匹配的是非错误对话消息 `m.role NOT IN ('error', 'compact-summary')` 或规范约定范围）。修改时同步核对 `packages/agent-core/tests/task/sqlite-store.test.ts` 与 `packages/desktop/tests/tasks/search-ipc.test.ts`。

---

## 2. 既有压缩、消息装配、快照与用量模型（`packages/agent-core`）

### 2.1 既有 `compact.ts` 实现剖析

- **位置**：`packages/agent-core/src/task/compact.ts`（grep `export function prepareCompactHistory`、`export async function compactHistory`）。
- **现状逻辑与票 01 改造点**：
  1. `prepareCompactHistory(history, keepRounds)`：
     - 过滤掉 `role === "error"`；
     - 找出所有 `message.role === "user"` 的下标 `turnStarts`；
     - **旧硬门槛**：`if (turnStarts.length <= keepRounds) throw new Error(\`当前历史不超过最近 \${keepRounds} 轮，没有可压缩的内容\`)`——**票 01 必须废除该死板门槛**，改为按 token 预算决定保留后缀，即使仅 1 轮长对话或单回合挂有庞大工具轨迹也能压缩！
  2. `compactHistory(options)`：
     - 调用 Vercel AI SDK `generateText`（无 `tools`，单轮摘要请求，`maxRetries: options.maxRetries`）；
     - 既有静态预算：`maxOutputTokens = Math.min(2048, Math.floor(contextWindowTokens / 8))`，分批输入预算 `batchBudget = Math.min(24_000, Math.floor(contextWindowTokens / 2)) - ...`；
     - **票 01 动态预算改造**：按被压缩范围体量与模型上下文窗口动态放大 `maxOutputTokens`（避免长任务多次压缩严重信息坍缩），同时保留与模型窗口挂钩的安全上限；支持拼接可选 `focus`（用户自定义重点保留说明）与增量合并前序检查点摘要；
     - 分批生成器 `historyBatches(messages, firstBudget, nextBudget)`：含按 Unicode 码点二分切分超长单条消息的 `takeFittingPrefix`（`Array.from(content)`，不切断代理对），可直接复用；
     - 失败保护：校验 `finishReason === "length" | "content-filter" | "error"`、空摘要、以及压缩后上下文未实质缩减（注意：在新架构下，“是否实质缩减”应对比压缩前后**送模有效上下文估算 tokens**——含被折叠出送模上下文的历史工具调用轨迹，而不只是纯 `StoredMessage` 文本！否则长工具回合只有 1 条短 user 消息 + 大量 `tool_calls` 时会误判“未释放上下文空间”）；
     - 用量入账：`await settleTaskUsage(result.usage, options.taskId, options.persistence, "main")`（子代理内部自动压缩则传 `"subagent"`）。
  3. **中断手动压缩写入假消息的旧代码位置（票 01 必删）**：
     - 位于 `packages/agent-core/src/task/agent-task.ts` 的 `compact(input)` `catch (error)` 分支（grep `压缩已中断，原有历史已保留。`）：
     - 现状在 `if (signal?.aborted)` 时调用了 `persistence.insertMessage({ ..., role: "assistant", content: "压缩已中断，原有历史已保留。", aborted: true })` 并 `context.push(interrupted)`。
     - **票 01 要求**：移除这段假 assistant 消息落库与入上下文逻辑；中断手动压缩零写库、零假消息，由宿主 `compact-finished`（`outcome: { status: "aborted" }`）驱动前端轻提示。

### 2.2 `AgentTask` / `TaskManager` 消息落库、工具轮次与送模装配

- **核心文件**：
  - `packages/agent-core/src/task/agent-task.ts`（`createAgentTask`）
  - `packages/agent-core/src/task/manager.ts`（`createTaskManager`、`mergeTranscript`）
  - `packages/agent-core/src/context/stored-message.ts`（`composeStoredMessageContent`）
  - `packages/agent-core/src/context/tokens.ts`（`estimateTokens`：CJK/全角字符按 `1 / 1.5` token 计，其余字符按 `1 / 4` token 计，向上取整）
- **`StoredMessage` 角色与恢复**：
  - `MessageRole = "user" | "assistant" | "error" | "compact-summary" | "goal-continuation"`（`task/types.ts`）。
  - 初始化时 `restoreContext(persistence.listMessages(record.id))` 过滤掉 `role !== "error"`。
  - `toModelMessage(message)`（`agent-task.ts`，grep `function toModelMessage`）：`message.role === "assistant"` 映射为 `{ role: "assistant", content }`，其余（`user`、`compact-summary`、`goal-continuation`）均映射为 `{ role: "user", content: composeStoredMessageContent(message) }`。
  - `composeStoredMessageContent(message)`（`context/stored-message.ts`）：将 `message.content`、`message.mentions`（`<attached-file path="...">...</attached-file>`）与 `message.questionAnswers`（`<question-answers>...</question-answers>`）拼成完整送模文本。
  - **跨回合 vs 回合内送模结构（极重要）**：
    - **跨回合（历史已完成回合）**：当前 `AgentTask` 跨回合只把 `StoredMessage[]`（user / assistant 最终回答 / goal-continuation，不含历史 `tool_calls` 与 `reasoning`）送给模型；**但注意**：若检查点发生在回合中途（Tier 2 回合内自动压缩）或跨回合保留最近后缀，`retainedFrom` 锚点语义必须与 `context` 装配严格对齐：
      - 跨回合边界：`messages = [checkpointSummaryAndLiveSnapshotUserMsg, ...messagesFromRetainedFromOnward]`；
      - 回合内边界：`pending: ModelMessage[]` 中保存的是当前回合的 `[assistantToolCallModelMsg, toolResultModelMsg, ...]` 对。
    - **回合内工具循环（`agent-task.ts` `sendMessage` 内的 `for (let round = 0; ; round += 1)`）**：
      - 每一轮调用 `streamText({ model, system, messages: [...context.map(toModelMessage), ...pending], tools, abortSignal: signal, providerOptions, maxRetries })`。
      - 当模型产生 `toolCalls` 时：
        1. 生成本轮唯一 `const toolRoundId = generateId()`（一次模型响应批量发出的所有并行/串行工具调用共享同一个 `toolRoundId`）；
        2. 从 `(await result.response).messages` 取出 `role === "assistant"` 的原始 SDK 消息推入 `pending`；
        3. 逐个执行工具后构造 `{ role: "tool", content: resultParts }` 推入 `pending`。
- **Host Call ID vs Provider Call ID 双 ID 陷阱**：
  - SQLite `tool_calls.id` 与 UI `ToolCallRecord.id` 使用的是宿主生成的 `call.hostCallId = generateId()`；
  - 而 `pending: ModelMessage[]` 里的 assistant `tool-call` part 与 tool `tool-result` part 配对使用的是模型返回的 `call.providerCallId`（即 `part.toolCallId`）！
  - **建议实现方式**：在 `sendMessage`（及 `subagent.ts` 的 `runSubagent`）回合内存中维护按轮次有序的轻量元信息数组（例如 `roundsMeta: Array<{ toolRoundId: string; assistantMsgIndex: number; toolMsgIndex: number; calls: Map<providerCallId, { hostCallId: string; toolName: string; argsPreview: string; isError: boolean; snapshot?: ToolResultSnapshotRef; resultSaveStatus?: ToolResultSaveStatus; imageNote?: string }> }>`）。这样：
    - **第一层（工具结果微压缩 / 存根折叠）** 可以按 `roundsMeta` 精确跳过最近 `N` 个工具轮次（默认 `N = 2`），直接把更早轮次 `pending[toolMsgIndex]` 里庞大输出或二进制图片块原地替换为紧凑存根，**100% 保持每个 `providerCallId` 一一配对不断裂**；
    - **第二层（回合内检查点摘要压缩）** 可以在保留最近尾部完整 `assistant(tool-call) + tool(tool-result)` 配对轮次的同时，绝不拆散任何一对 `tool-call` / `tool-result`！
- **内联图片工具输出结构（`toolResultOutput` in `agent-task.ts`，grep `function toolResultOutput`）**：
  - 当 `attachToolImages && result.images?.length`（如计算机操作截屏 / 浏览器截图 / 读图片文件）时，`ToolResultPart.output` 为 `{ type: "content", value: [{ type: "text", text: result.output }, ...images.map(img => ({ type: "file", data: img.data, mediaType: img.mediaType }))] }`。
  - 第一层存根折叠时必须将其整体替换为 `{ type: "text", value: stubText }`，剥离 `file` 二进制 base64 数据，并在 `stubText` 中保留工具名、关键参数摘要、成功/错误状态及截图/产物路径说明（`result.output` 中原本已带路径文本或 `[snapshotRef]`）。

### 2.3 `tool_result_snapshots` 与 `read_tool_result`（ADR 0036）

- **位置**：`packages/agent-core/src/tools/result-snapshot.ts`（grep `TOOL_RESULT_TEXT_BUDGET`、`captureToolResult`、`createReadToolResultTool`）。
- **机制**：
  - 单次工具文本内联预算 `TOOL_RESULT_TEXT_BUDGET = 8192` 字节；参数预览预算 `1024` 字节（`previewToolArguments`）。
  - `startToolResultCapture(persistence, base, executorId)` 在工具执行前预分配 `ref`（写入 `capture_state = 'pending'`）；`read_tool_result` 自身不重复捕获快照（`toolName !== READ_TOOL_RESULT_NAME`）。
  - `captureToolResult(persistence, base, result, executorId)` 将完整未截断 `arguments` 与 `output` 写入 `tool_result_snapshots`（`capture_state = 'complete'`），并在返回的 `ToolCallRecord` 上挂载：
    - `snapshot?: { ref, totalBytes, totalLines }`
    - `resultSaveStatus: "saved" | "failed"`（若 SQLite 写入异常则降级为 `"failed"` 且无 `snapshot`）。
  - `createReadToolResultTool(persistence, taskId, executorId)`：按 `executorId` 严格隔离归属（主任务 `executorId = null` 只能读主任务快照；子代理 `executorId = entry.subagentId` 只能读自身快照），支持 `{ ref, offset, limit }` 分页回读。
- **与第一层微压缩衔接**：
  - 若 `call.resultSaveStatus === "saved" && call.snapshot?.ref`：存根中附带 `ref=${call.snapshot.ref}（${call.snapshot.totalBytes} bytes, ${call.snapshot.totalLines} lines，可用 read_tool_result 按需分页回读）`；
  - 若 `call.resultSaveStatus === "failed"` 或无 `snapshot`（如 `read_tool_result` 自身输出被折叠）：存根中保留简短头尾预览摘要，**绝不编造不存在的 `ref`**！

### 2.4 模型上下文窗口与执行设置解析

- **上下文窗口四级解析**：`resolveContextWindowOf(profile, modelId)`（`packages/agent-core/src/provider/provider-profile.ts`，并已从 `packages/agent-core/src/index.ts` 导出，grep `export function resolveContextWindowOf`）：
  1. 当前模型条目显式 `ModelEntry.contextWindowTokens`
  2. 预置模型表 `findPresetModelWindow(modelId)`
  3. 兼容旧字段 `profile.contextWindowTokens`
  4. 兜底 `DEFAULT_CONTEXT_WINDOW_TOKENS = 128_000`
- **执行设置零 IPC 注入模式**：
  - `packages/agent-core/src/task/execution-settings.ts` 定义范围与默认常量（`DEFAULT_COMPACT_KEEP_ROUNDS = 3`、`DEFAULT_CONTEXT_WARNING_THRESHOLD_PERCENT = 80`、`MIN_CONTEXT_WARNING_PERCENT = 50`、`MAX_CONTEXT_WARNING_PERCENT = 95` 等）。
  - `packages/desktop/src/bootstrap.ts`（grep `compactKeepRounds:`）将 `agentSettings` 内存缓存包装为零参纯函数注入 `createTaskManager`：
    - `toolRoundsLimit: () => agentSettings.get().maxToolRounds`
    - `compactKeepRounds: () => agentSettings.get().compactKeepRounds`
    - `modelMaxRetries: () => agentSettings.get().modelMaxRetries`
    - `subagents.maxToolRounds: () => agentSettings.get().maxSubagentToolRounds`
  - **票 02/03/04 扩展建议**：在 `CreateAgentTaskOptions` / `CreateTaskManagerOptions` / `SubagentsConfig` 上沿用完全一致的零参读取器（如 `autoCompactEnabled?: () => boolean`、`autoCompactThresholdPercent?: () => number`），每次模型请求前实时求值，无需异步 IPC，修改设置后对运行中任务的下一次模型请求和下一个子代理立即生效。

### 2.5 `TaskUsage` 累计入账 vs 当前上下文用量锚点（ADR 0029 + ADR 0047）

- **累计账本**：`packages/agent-core/src/task/usage.ts` 中的 `settleTaskUsage(usageSource, taskId, persistence, bucket: "main" | "subagent")`（grep `export async function settleTaskUsage`）。
  - 累加到 `tasks` 表四列：`main_input_tokens`、`main_output_tokens`、`subagent_input_tokens`、`subagent_output_tokens`。
  - 主对话、主任务手动/自动压缩、`verifyGoal` 均记入 `"main"`；子代理对话及子代理内部自动压缩均记入 `"subagent"`。
- **AI SDK `inputTokens` 提取方式**：
  - `streamText`：在 `for await (const part of result.fullStream)` 结束后，`const usage = await result.usage;`（`agent-task.ts` 与 `subagent.ts` 均已在此处调用 `settleTaskUsage(result.usage, ...)`），`usage.inputTokens` 为 `number | undefined`。
  - **锚点校准原则（票 02/03/04）**：
    - 当主任务（或子代理自身）常规 `streamText` 请求返回有限正整数 `usage.inputTokens`（`typeof usage.inputTokens === "number" && Number.isFinite(usage.inputTokens) && usage.inputTokens > 0`）时，记录锚点 `{ anchorInputTokens: usage.inputTokens, anchoredEstimatedTokens: estimatedAtThatCall }`（或记录该次请求之后新增消息/工具结果的增量估算 `deltaTokens`，当前上下文用量 = `anchorInputTokens + postAnchorDeltaEstimatedTokens`）；
    - 当 Provider 未返回有效 `inputTokens`、任务尚无请求、刚完成切换/生成新检查点（检查点摘要重置了送模上下文基线，旧锚点立刻失效！）、或应用重启恢复尚无内存锚点（亦可选择将最近锚点持久化或冷启动回退纯有效上下文估算）时，平滑回退到**当前有效送模上下文（系统提示词 + AGENTS.md/技能已加载文本 + 工具定义估算开销 + 最新检查点摘要 + `retainedFrom` 起消息 + 当前回合未折叠工具消息）**的完整本地估算；
    - **切勿用 `compact` 摘要请求或 `verifyGoal` 判定请求的 `inputTokens` 覆盖主对话的上下文用量锚点**（因为它们的 prompt 不是主对话送模上下文）！

---

## 3. 宿主确定性活跃现场快照、计划模式、子代理与目标模式

### 3.1 工作计划（`update_plan`）读取与参数截断陷阱

- **位置**：
  - `packages/agent-core/src/tools/update-plan.ts`（`UPDATE_PLAN_TOOL_NAME = "update_plan"`、`PlanStep`）
  - `packages/ui/src/lib/plan-view.ts`（`parsePlanSteps`、`deriveLatestPlan`）
  - `packages/agent-core/src/tools/result-snapshot.ts`（`previewToolArguments`）
- **存储方式**：无独立 SQLite 表，从工具调用记录中取最后一次 `toolName === "update_plan" && !isError` 的调用参数 `{ explanation?, plan: [{ step, status }] }`。
- **极易踩中的截断陷阱**：
  - 主任务每次工具调用落入 `tool_calls` 表前都会经过 `captureToolResult` → `previewToolArguments(rawArguments)`（`1024` UTF-8 字节上限）！
  - 当工作计划步骤较多、JSON 超过 `1024` 字节时，`tool_calls.arguments` 会被压缩成 `{"_preview":{"plan":{"statuses":"ci...","current":...,"next":...}}}`，**丢失其余步骤文本**！而完整未截断的 `arguments` 存储在 `tool_result_snapshots.arguments`（通过 `call.snapshot?.ref` 经 `persistence.toolResultSnapshot(taskId, ref)` 读取）！
  - **正确读取方式**：
    - 主任务：找最新一条 `toolName === "update_plan" && !isError` 的 `ToolCallRecord`，优先从 `call.snapshot?.ref ? persistence.toolResultSnapshot(taskId, call.snapshot.ref)?.arguments : undefined` 取完整 JSON，回退 `call.arguments`（同时在回合内存中也可直接缓存最新成功 `update_plan` 的完整步骤）。
    - 子代理：在 `packages/agent-core/src/task/subagent.ts` 的 `runSubagent` 工具循环中，`call.input` 本身就在内存里（当 `call.toolName === "update_plan" && !executed.isError` 时直接记录最新 `plan` 步骤即可，也可从 `toolResultSnapshot` 回读）。

### 3.2 存活终端会话查询与单测注入陷阱

- **位置**：
  - `packages/agent-core/src/terminal/types.ts`（`TerminalSessionRecord`：`sessionId`、`taskId`、`name`、`origin: "agent" | "user"`、`executorId: string | null`、`status: "running" | "exited"`、`title`）
  - `packages/agent-core/src/terminal/manager.ts`（`TerminalSessionManager.sessionsFor(taskId)`）
  - `packages/desktop/src/terminal/terminal-lifecycle.ts`（`recordTerminalSessionEvent`：把 `TerminalSessionManager.onEvent` 同步写入 SQLite `terminal_sessions` 表）
  - `packages/desktop/src/bootstrap.ts`（将 `terminalSessions` 同时传给 `createTaskManager` 与 `recordTerminalSessionEvent`）
- **细微陷阱**：
  - 在桌面生产环境中，`bootstrap.ts` 绑定了 `recordTerminalSessionEvent`，所以 `persistence.listTerminalSessions(taskId).filter(s => s.status === "running")` 与 `terminalSessions.sessionsFor(taskId).filter(s => s.status === "running")` 一致。
  - 但在 `packages/agent-core/tests/` 的纯内核单测中，若测试只向 `createTaskManager({ persistence, terminalSessions })` 注入了 `TerminalSessionManager` 而未挂载 `desktop` 的 `recordTerminalSessionEvent`，`persistence.listTerminalSessions(taskId)` 会是空的！
  - **最佳实践**：在 `TaskManager` → `AgentTask` 中优先查询注入的 `terminalSessions?.sessionsFor(taskId).filter(s => s.status === "running")`（`createTaskManager` 已经接收了 `options.terminalSessions`！只需把 `listRunningTerminals: () => terminalSessions?.sessionsFor(record.id).filter(s => s.status === "running") ?? persistence.listTerminalSessions(record.id).filter(s => s.status === "running")` 传给 `createAgentTask`），桌面生产与纯内核单测都能 100% 拿到实时存活终端（`sessionId`、`name`、`origin`、`title`）！
  - **隔离注意**：子代理没有终端工具（`subagent.ts` 不暴露 `terminal_*` 工具），子代理内部活跃现场快照只需包含子代理自身最新工作计划（`update_plan`）与进行中事项，**不得混入主任务终端会话或主任务工作计划**。

### 3.3 计划模式 `<proposed_plan>` 与「实施计划」有效性（ADR 0037）

- **三处判定点（票 01 必须全部对齐）**：
  1. **内核纯函数**：`packages/agent-core/src/task/proposed-plan.ts` 中的 `latestProposedPlan(messages)`（grep `export function latestProposedPlan`）：
     - 现状遍历 `messages`：遇到 `role === "user" || role === "error" || role === "compact-summary"` 会把 `latest = null` 清空！
     - 若新检查点独立存储在检查点表（不作为 `role: "compact-summary"` 混入 `persistence.listMessages(taskId)`），则 `manager.messages(taskId)` 天然不会清空 `latestProposedPlan`；若出现在任何消息序列中，必须确保非破坏式检查点**绝不清空** `latestProposedPlan`！
  2. **宿主 IPC 校验**：`packages/desktop/src/tasks/task-ipc.ts` 中的 `assertImplementable(taskId, messageId)`（grep `function assertImplementable`）：
     - 校验当前 `collaborationMode === "plan"`、任务空闲且输入队列为空、且 `latestProposedPlan(manager.messages(taskId))?.messageId === messageId`。
  3. **前端消息流渲染（极易漏掉的陷阱！）**：`packages/ui/src/components/MessageStream.tsx`（grep `const proposalMessages`）：
     - `MessageStream` 从 `props.items`（`MessageSegment[]`）组装 `proposalMessages` 传给 `latestProposedPlan(proposalMessages)` 以决定哪张方案卡显示 `data-testid="implement-plan"` 按钮！
     - 现状代码：`if (item.kind === "user" || item.kind === "error" || item.kind === "compact-summary") proposalMessages.push(...)`。
     - **陷阱警示**：新的压缩检查点段（建议独立 `kind: "compact-checkpoint"`）**绝不能作为 `role: "compact-summary"` 推入 `proposalMessages`**，否则计划模式下手动或自动压缩后，最新闭合 `<proposed_plan>` 卡上的「实施计划」按钮会立刻消失！
  4. **计划模式下的活跃现场快照**：当任务处于 `collaborationMode === "plan"`（或存在最新有效 `latestProposedPlan`）时，宿主确定性活跃现场快照还应记录当前处于计划模式及最新闭合 `<proposed_plan>` 摘要/状态，防止压缩后模型误以为已切回默认执行模式。

### 3.4 目标模式循环、忙时 `/compact` 拦截与完成判定（ADR 0035，票 05）

- **核心文件**：
  - `packages/desktop/src/tasks/goal-orchestrator.ts`（`createGoalOrchestrator`：驱动工作轮 → `verifyGoal` → `sendContinuation` 循环）
  - `packages/agent-core/src/goal/verifier.ts`（`GOAL_VERIFICATION_MARKER = "[goal-verification]"`、`buildGoalVerificationPrompt`、`requestGoalVerdict`）
  - `packages/agent-core/src/goal/continuation.ts`（`composeGoalContinuationPrompt`）
  - `packages/agent-core/src/goal/budget.ts`（`taskUsageTokens`、`evaluateGoalBudget`）
  - `packages/agent-core/src/task/manager.ts`（`requestVerification`、`verifyGoal`）
- **Goal Verification 与检查点协同（票 05）**：
  - 现状 `requestVerification`（`manager.ts`，grep `async function requestVerification`）把 `persistence.listMessages(taskId)` 全量消息和 `persistence.listToolCalls(taskId)` 全量工具调用传给 `buildGoalVerificationPrompt(goal, evidence)`。
  - `verifier.ts` 目前已有工具证据有界倒序预算（` VERIFICATION_EVIDENCE_TOTAL_BUDGET = 16_384`、`VERIFICATION_CALL_OUTPUT_BUDGET = 4_096`），但**对话消息仍是全量拼接**，长程多轮续跑后会让判定请求自身撑爆上下文窗口。
  - **票 05 改造点**：
    - 当任务存在压缩检查点时，`requestVerification` / `buildGoalVerificationPrompt` 改为注入：**目标原文 + 最新压缩检查点结构化摘要（含活跃现场快照）+ `retainedFrom` 锚点以来的保留对话消息 + `retainedFrom` 以来的有界工具调用证据**；无检查点时保持原有全量消息 + 有界工具证据路径。
    - **严禁丢失 E2E 识别锚点**：判定请求的 `system` 提示词首部必须继续保留 `GOAL_VERIFICATION_MARKER`（`"[goal-verification]"`），因为 `packages/desktop/e2e/goal-stub.mjs` 靠它分流工作轮与判定轮！
- **目标进行中拦截手动 `/compact` 的两处文案（票 05 同步更新）**：
  1. `packages/ui/src/lib/slash-command-actions.ts` 中的 `busyCommandFeedback`（grep `目标进行中不能压缩历史`）：当前文案为 `"目标进行中不能压缩历史：请先暂停目标（完成判定依赖完整历史）（输入已保留）"`；
  2. `packages/desktop/src/tasks/task-ipc.ts` 中的 `IPC.tasks.compact` 处理器（grep `目标进行中，请先暂停目标再压缩历史`）：当前抛错 `"目标进行中，请先暂停目标再压缩历史"`（以及上方 `manager.ts` / 注释中的旧措辞）。
  - 票 05 需将上述提示更新为：说明**目标运行中会自动管理与压缩上下文，如需手动压缩请先暂停目标**（保留前端忙时斜杠命令“输入已保留”一致交互体验与单测断言同步）。

### 3.5 子代理运行循环（ADR 0021，票 04）

- **位置**：`packages/agent-core/src/task/subagent.ts` 中的 `createSubagentTools` 与 `runSubagent`（grep `async function runSubagent`）。
- **关键事实**：
  - **模型与窗口解析**：`const resolved = (await config.resolveModel()) ?? fallback;`，可直接调用 `resolveContextWindowOf(resolved.profile, resolved.model)` 获得该子代理自身模型的真实 `contextWindowTokens`（子代理可配置独立便宜/小窗口模型，绝不能误用父任务窗口！）。
  - **工具循环与持久层隔离**：
    - 子代理内存送模消息数组为 `const messages: ModelMessage[] = [{ role: "user", content: entry.task }]`；
    - 每轮 `flushRound()` 将子代理文本/思考写入 `subagent_messages`，每次工具调用经 `captureToolResult(..., entry.subagentId)` 写入 `tool_result_snapshots` + `subagent_tool_calls`，并发出 `subagent-progress` 事件供右侧子代理面板展示。
    - **静默两层自动压缩（票 04）只改写子代理内存中的 `messages: ModelMessage[]`**，**绝不删改** `subagent_messages` / `subagent_tool_calls` 表，**绝不写入**主任务检查点表，**绝不向主任务消息流发射**压缩检查点事件或系统通知！
  - **子代理用量与中断**：
    - 子代理内部第二层摘要生成请求使用子代理自身的 `languageModel`，通过 `settleTaskUsage(compactResult.usage, taskId, persistence, "subagent")` 计入 `"subagent"` 桶；
    - 摘要请求必须绑定子代理 `abortSignal: signal`，父回合点击停止时立即中断，不残留后台请求；
    - 若子代理内部摘要生成失败，静默降级继续使用第一层微压缩后的子代理上下文推进，不因压缩失败直接令子代理报错退出。

---

## 4. 桌面宿主运行时、执行设置、`/status`、导出与通知（`packages/desktop`）

### 4.1 IPC 与 Preload 契约

- **文件**：
  - `packages/desktop/src/shared/ipc.ts`（`IPC`、`TaskEventEnvelope`、`TaskActivity`、`TaskView`、`TaskStatusInfo`、`AgentSettings`、`TaskApi`、`CodexLikeApi`）
  - `packages/desktop/src/preload.ts`（`taskApi`、`api`）
  - `packages/ui/src/dev/browser-stub.ts`
- **手动压缩参数扩展（票 01 + 票 02）**：
  - 现状 `IPC.tasks.compact` 签名为 `compact(taskId: string): Promise<CompactResult>`（`task-ipc.ts`、`ipc.ts`、`preload.ts`、`manager.ts`、`agent-task.ts`）。
  - 票 01 需支持可选重点保留说明 `focus?: string`（例如 `compact(taskId: string, options?: { focus?: string })` 或 `compact(taskId: string, focus?: string)`——推荐可选尾参，兼容无参调用与一键压缩按钮调用）。
- **`TaskView` / `TranscriptItem` 历史恢复契约**：
  - `TaskManager.transcript(taskId)`（`packages/agent-core/src/task/manager.ts` 中的 `mergeTranscript`）返回 `TranscriptItem[]`，经 `IPC.tasks.get` 放入 `TaskView.transcript` 传给前端 `initialTranscript(view.transcript)`（`packages/ui/src/lib/task-view.ts`）。
  - 现状 `TranscriptItem` 为 `{ kind: "message"; message } | { kind: "tool"; call } | { kind: "subagent"; subagent } | { kind: "goal-verification"; verification }`，按时间戳稳定归并排序。
  - **票 01 关键衔接**：将非破坏式压缩检查点作为一等 `TranscriptItem`（如 `{ kind: "compact-checkpoint"; checkpoint: CompactCheckpointRecord }`）纳入 `mergeTranscript`（按检查点真实发生时间 `createdAt` 及序号归并！）并在实时发生时发出对应 `TaskEvent`（或携带在 `compact-finished` / `auto-compact-checkpoint` 事件中由 `applyTaskEvent` 原地插入），即可同时满足：**跨回合检查点落在两轮之间、回合内检查点落在对应工具轮次之后、切换任务与重启应用从 SQLite 100% 原位恢复**！

### 4.2 运行时互斥、输入队列排空、退出门禁与系统通知

- **核心文件**：
  - `packages/desktop/src/tasks/task-ipc.ts`（`registerTaskHandlers`、`beginExecution`、`deliverMessage`、`IPC.tasks.compact`、`IPC.tasks.interrupt`）
  - `packages/desktop/src/tasks/live-tasks.ts`（`createLiveTaskRegistry`）
  - `packages/desktop/src/notifications/task-notifications.ts`（`createTaskNotifications`）
- **宿主层机制核查**：
  1. **任务并发槽位与退出门禁**：
     - 手动 `IPC.tasks.compact` 调用 `track(taskId, run)` 与 `beginExecution(taskId)`。`hasWork()` 检查 `tasks.size > 0 || executions.size > 0`，因此手动压缩在途时，关闭窗口/退出应用**已经会自动触发退出确认屏障**，确认退出时 `stopAndDrain()` 会触发 `AbortController.abort()` 中断压缩。
     - 回合内自动压缩（票 03）运行在当前 `deliverMessage` / `goalOrchestrator` 的同一 `executionId`、`AbortController` 与任务并发槽位内（不额外抢占第二个任务并发槽位，`runStartedAt` 计时连续不断）。
  2. **手动压缩期间的输入队列入队与排空（发现一处重大前端阻塞点！）**：
     - **宿主后端已就绪**：手动压缩持有 `beginExecution(taskId)`，此时调用 `IPC.tasks.send`（`deliverMessage`）会看到 `management.execution(taskId)?.running === true`，自动走 `queues.enqueue(taskId, sendSnapshot)` 入队；且手动压缩在 `finally { end(); }` 中释放 `beginExecution` 时，`end()` 会自动调用 `queues.onIdle(taskId)` 按序排空队列！
     - **前端阻塞陷阱（票 01 必改！）**：在 `packages/ui/src/pages/WorkspacePage.tsx` 中（grep `compacting`）：
       - 现状 `send()` 顶部写了 `if (!text || ... || compacting || ...) return;`；
       - 现状 `<MessageComposer>` 传入了 `disabled={... || compacting || ...}`，且 `streaming={streaming}` 未包含 `compacting`（按钮没切到「加入队列」+「停止」态，而是直接把输入框锁死了！）；
       - 现状 `MessageStream.tsx` 里的 `compacting-indicator` 文案写着 `"正在压缩历史为摘要…（压缩期间输入已暂停）"`！
       - **票 01 修复要点**：放开手动压缩期间 `WorkspacePage` 的普通消息入队通道（不再因 `compacting` 禁用 `MessageComposer` 或拦截 `send()`，让发送按钮在 `streaming || compacting` 时呈现「加入队列」+「停止」按钮；同时保留 `handleSubmit` 中 `(streaming || compacting) && submission.name !== "plan"` 对斜杠命令的 `busyCommandFeedback` 拦截，并更新 `compacting-indicator` 文案去掉“压缩期间输入已暂停”）！
  3. **后台任务系统通知（ADR 0043）**：
     - `packages/desktop/src/notifications/task-notifications.ts` 中的 `observe(envelope)`（grep `switch (event.type)`）只监听 `"error"`、`"assistant-done"`、`"interaction-request"` 三类事件。
     - 手动压缩事件（`compact-start` / `compact-finished`）与新增的自动压缩阶段/检查点事件天然**不会**误发系统通知（切勿在手动或自动压缩完成时发射 `assistant-done` 事件！）。

### 4.3 执行设置存储（`AgentSettings`）

- **位置**：
  - `packages/desktop/src/execution/agent-settings-store.ts`（`createAgentSettingsStore`、`parseAgentSettingsInput`、`DEFAULT_AGENT_SETTINGS`，持久化于 `~/.codexlike/agent-settings.json`）
  - `packages/desktop/src/execution/agent-settings-ipc.ts`
  - `packages/desktop/src/shared/ipc.ts`（`export interface AgentSettings`）
- **票 02 扩展要点**：
  - 新增 `autoCompactEnabled: boolean`（默认 `true`）：
    - 旧版 `agent-settings.json` 缺少 `autoCompactEnabled` 字段时，`readRaw` / 合并默认值的逻辑需平滑回退为 `true`；
    - `parseAgentSettingsInput` 校验 `typeof record.autoCompactEnabled === "boolean"`（非法类型拒绝或按既有 store 约定抛校验错误，与其余字段校验风格保持一致，详见 `packages/desktop/tests/execution/agent-settings-store.test.ts`）。
  - 阈值字段 `contextWarningThresholdPercent`（整数 `50`–`95`，默认 `80`）：
    - **强烈建议保留 JSON 存储键名与 `AgentSettings.contextWarningThresholdPercent` 字段名**（或在内核新增别名常量的同时保留该属性名），这样既有 `~/.codexlike/agent-settings.json` 用户自定义阈值（例如 `75`）零迁移无缝升级为“自动压缩触发阈值（关闭自动压缩时作为上下文告警阈值）”，且避免无谓破坏大量无关测试 fixture！
    - 注意：向 `AgentSettings` 接口新增 `autoCompactEnabled: boolean` 后，需同步补齐测试中的字面量 fixture：`packages/ui/src/dev/browser-stub.ts`、`packages/ui/tests/context-warning-settings.test.ts`、`packages/ui/tests/settings-d-language.test.tsx`、`packages/ui/tests/settings-page-ui.test.tsx`、`packages/desktop/tests/execution/agent-settings-store.test.ts`、`packages/desktop/tests/execution/agent-settings-ipc.test.ts`。

### 4.4 `/status`（`buildTaskStatus`）与任务导出

- **`/status` 组装与格式化**：
  - 宿主侧：`packages/desktop/src/tasks/status.ts` 中的 `buildTaskStatus(input)`（grep `export function buildTaskStatus`）构造 `TaskStatusInfo`（`packages/desktop/src/shared/ipc.ts`）。
  - 前端格式化：`packages/ui/src/lib/slash-command-actions.ts` 中的 `formatTaskStatus(status)`（grep `export function formatTaskStatus`）。
  - **票 01 + 票 02 改造点**：
    - `estimatedContextTokens`（或升级后的统一当前上下文用量字段）改用**最新有效送模上下文口径**（存在 `inputTokens` 锚点时使用锚点 + 锚点后增量估算；刚压缩完或无锚点时使用最新检查点摘要 + 活跃现场快照 + `retainedFrom` 起消息 + 系统/资源/工具定义的估算）；
    - `TaskStatusInfo` 可携带上下文用量来源/自动压缩配置与检查点信息（`compactCount`、最近一次压缩触发方式 `manual` / `auto`、前后 token 变化等），与输入栏底栏指示器**共用同一计算源**，保证 `/status` 与底栏展示的当前上下文 token 数及百分比完全一致；
    - 保持 `TaskStatusInfo.usage`（四列累计总量 + 子代理份额，ADR 0029）不变，严禁混淆“当前上下文窗口占用”与“任务累计消耗 token”。
- **任务导出（关键现状核查！）**：
  - **现状**：
    1. 单轮回复导出：`packages/ui/src/components/AssistantActions.tsx`（`data-testid="assistant-export"`，调用 `window.codexlike.files.saveText({ defaultName, content })`，由 `packages/desktop/e2e/export-markdown.mjs` 覆盖）；
    2. 子代理记录导出：`packages/ui/src/lib/subagent-export.ts`（`subagentExportMarkdown`）+ `SubagentRailPanel.tsx`（`data-testid="subagent-export"`，同样调用 `window.codexlike.files.saveText`）；
    3. **主任务级完整记录导出目前尚未单独抽成纯函数**。
  - **票 01 导出要求落地指引**：
    - 一方面，因为检查点之前的所有历史回合与过程段均完整保留在 `MessageStream` 中，每一轮（含检查点之前的早期回合）上的 `data-testid="assistant-export"` 按钮天然继续可用（不得破坏 `e2e/export-markdown.mjs`！）；
    - 另一方面，票 01 验收要求（Story 16 / 票 01 要点 9：“导出任务记录时，按时间线完整输出检查点前后的全部对话回合、过程段与压缩检查点摘要”）：应参照 `packages/ui/src/lib/subagent-export.ts` 提取主任务 Markdown 导出纯函数（如 `packages/ui/src/lib/task-export.ts` `taskExportMarkdown({ title, items })`），按时间线遍历 `MessageSegment[]` 输出检查点前后的全部用户消息、思考/工具/子代理过程段、压缩检查点摘要与助手正文，并在任务菜单（`TaskContextMenu.tsx` 或顶栏操作区）接线 `window.codexlike.files.saveText`，同时用单测直接断言 `taskExportMarkdown` 在含跨回合与回合内检查点时的完整输出！

---

## 5. 前端组件、斜杠命令、提示条与消息流（`packages/ui`）

### 5.1 斜杠命令菜单与命令规划器

- **命令元数据**：`packages/agent-core/src/composer/slash-command.ts` 中的 `SLASH_COMMANDS`（grep `name: "compact"`）：
  - 现状：`{ name: "compact", description: "压缩历史为摘要（保留最近 3 轮）", argumentHint: null }`。
  - **票 01 改动**：更新 `description`（去除“保留最近 3 轮”旧话术，体现非破坏式压缩上下文）并将 `argumentHint` 设为可选参数提示（如 `"[重点保留说明]"`，参考同文件 `model` 的 `"[模型名]"` 与 `goal` 的 `"<目标描述>"`）。
- **输入解析**：`packages/agent-core/src/composer/parse.ts` 中的 `resolveComposerSubmission` **已原生支持任意斜杠命令携带 `argument`**（无需改解析器，`/compact 保留鉴权结论` 已解析为 `{ kind: "slash-command", name: "compact", argument: "保留鉴权结论", raw: ... }`）。
- **动作分发**：`packages/ui/src/lib/slash-command-actions.ts`：
  - `SlashCommandAction`：将 `| { type: "compact" }` 升级为 `| { type: "compact"; focus?: string }`（`command.argument.trim()` 非空时带入 `focus`）；
  - `clearsCommandInput(action)`：`action.type === "compact"` 保持返回 `true`；
  - `WorkspacePage.tsx` `runSlashCommand` 分支把 `action.focus` 透传给 `compactHistory(action.focus)` → `window.codexlike.tasks.compact(currentId, ...)`；
  - 单测同步：`packages/ui/tests/slash-command-actions.test.ts` 与 `packages/ui/tests/composer-menu.test.ts`。

### 5.2 `WorkspacePage.tsx`、输入栏底栏（Composer Toolbar）与告警提示条

- **新建任务态 vs 活跃任务态**：
  - 当处于新建任务草稿页（尚未发出首条消息建库，`draft !== null`）时，`WorkspacePage.tsx` 渲染的是 `<NewTaskStart>`（`packages/ui/src/components/NewTaskStart.tsx`），**不渲染** `<MessageComposer>`；
  - 当没有选中任何任务且无草稿（`currentId === null && !draft`）时，虽然渲染了空态 `<MessageComposer disabled />`，但此时 `props.approvalMode === null`（可作为“无活跃任务记录”的判据，或显式传 `contextUsage: ContextUsageView | null`）。
  - 因此当 `contextUsage === null`（新建任务未落库 / 空工作台）时，底栏不挂载上下文用量指示器，天然满足票 02“新建任务尚未产生任务记录时不展示空白或报错的用量组件”。
- **`MessageComposer.tsx` 底栏布局（票 02 一键压缩与用量浮层挂载位）**：
  - 位置：`packages/ui/src/components/MessageComposer.tsx`（grep `data-testid="composer-toolbar"` 或 `ModelThinkingSelect`）。
  - 底栏左侧已有：`ComposerShortcuts`（`+` 附件/`@`/`/`）、权限档位 `approval-mode-select`、`ComposerModeChip`（计划模式胶囊）。
  - 底栏右侧已有：`VoiceInputButton`、`ModelThinkingSelect`、`composer-skills` 按钮、以及发送/入队/停止按钮。
  - **推荐挂载位**：底栏右侧工具簇（例如 `ModelThinkingSelect` / `composer-skills` 旁），仅当存在活跃任务时渲染紧凑型上下文用量指示器（小圆环/胶囊进度 + 百分比文本，D 语言克制灰阶，高占用时柔和暖色强调）。
  - **浮层交互复用**：项目已有成熟的悬停/点击双态稳定浮层 Hook `packages/ui/src/lib/use-stable-popover.ts`（`useStablePopover`，支持悬停延迟收起、点击锚定、外部点击与 `Escape` 关闭，且无 `window` SSR 环境安全！）及 D 语言浮层样式 `rounded-[10px] border border-line bg-surface p-3 shadow-popover`（参考 `packages/ui/tests/popover-family-ui.test.tsx`）。
  - **浮层内容与按钮禁用条件**：
    1. `当前上下文用量 / 模型上下文窗口 tokens（百分比）`
    2. 自动压缩状态（如 `自动压缩：已开启（80% 触发）` 或 `自动压缩：已关闭（80% 告警）`）
    3. 「立即压缩上下文」按钮：复用 `WorkspacePage` 的无参 `compactHistory()` 链路；在**任务流式运行中、手动压缩中、无有效可压缩上下文、目标模式运行中、任务已归档**时置灰禁用并给出明确原因文案。
  - **窄窗防溢出**：注意底栏在 `NARROW_WIDTH`（见 `packages/desktop/e2e/helpers.mjs` 与 `e2e/width-tiers.mjs`）下不能横向撑破 `innerWidth`，指示器触发钮宜使用 `shrink-0 whitespace-nowrap text-xs`。
- **实时刷新与上下文告警 Toast 收敛（票 02）**：
  - 位置：`packages/ui/src/pages/WorkspacePage.tsx`（grep `refreshContextWarning`）与 `packages/ui/src/lib/context-warning.ts`（`contextWarningMessage`）。
  - 刷新时机：任务加载/切换、回合结束（`assistant-done` / `error`）、工具结果返回（或节流刷新状态/随事件携带最新上下文用量快照）、手动/自动压缩结束（`compact-finished` / 自动压缩检查点事件）、切换模型（`selectModel`）、设置页返回工作台（保存 `agentSettings` 后）。
  - **告警 Toast 新规则**：
    - `autoCompactEnabled === true` 时：**常规对话达到阈值不再弹上下文告警 Toast**（交给自动压缩无缝接管）；仅当**刚刚完成一次手动或自动压缩后上下文占用仍 ≥ 阈值**时，给出温和提示建议新开任务或切换更大窗口模型；
    - `autoCompactEnabled === false` 时：保留达阈值弹出上下文告警 Toast 的能力（提醒可点击输入栏上下文指示器一键压缩或执行 `/compact`）。

### 5.3 消息流、检查点分隔条、「只看正文」与底栏运行阶段指示

- **核心文件**：
  - `packages/ui/src/lib/task-view.ts`（`MessageSegment`、`initialTranscript`、`applyTaskEvent`、`deriveTurnId`）
  - `packages/ui/src/lib/turn-view.ts`（`groupTurns`、`isHideableSegment`、`groupConsecutiveTools`、`foldTerminalReads`、`groupToolRounds`、`foldTurnThinking`）
  - `packages/ui/src/lib/collapse-memory.ts`（`useCollapseState(key, initial)`：模块级 `Map<string, boolean>`，切换其他任务再切回自动记住展开/折叠状态！）
  - `packages/ui/src/components/MessageStream.tsx`（`CompactSummaryBlock`、`RunningElapsed`、`data-testid="running-indicator"`、`data-testid="running-label"`）
- **跨回合 vs 回合内检查点在 `turn-view.ts` 中的精确排布原理**：
  - `groupTurns(segments)` 按 `segment.turnId` 将连续同 `turnId` 的段归入同一个 `ConversationTurn`！
  - **跨回合检查点**（手动压缩，或回合开始前触发的自动压缩）：
    - 在 `task-view.ts` 中赋给该检查点段独立的 `turnId: \`compact-checkpoint-\${checkpoint.id}\``；
    - `groupTurns` 会将其独立成一个无 `user` 气泡的独立单元，精确渲染在**上一回合与下一回合之间**！
  - **回合内检查点**（工具循环中途触发的第二层自动压缩）：
    - 在 `task-view.ts` 中赋给该检查点段当前外层回合的 `turnId`（`deriveTurnId(segments, ...)`）；
    - 在 `turn-view.ts` 的四级折叠流水线（`groupConsecutiveTools` → `foldTerminalReads` → `groupToolRounds` → `foldTurnThinking`）中，将该检查点段作为非工具/非思考的 `passthrough` 项透传：它会**自然切断前后工具轮次的聚合**，精确停留在触发压缩的那个工具轮次之后、后续工具轮次与最终助手正文之前！
- **「只看正文」（`finalTextOnly`）可见性**：
  - `packages/ui/src/lib/turn-view.ts` 中的 `isHideableSegment(segment)`（grep `export function isHideableSegment`）：对新检查点段（如 `case "compact-checkpoint": return false;`）返回 `false`，即可保证开启「只看正文」时压缩检查点分隔条始终保留在时间线上不被隐藏，且展开检查点查看摘要亦不受影响！
- **旧版 `compact-summary` 只读兼容 vs 新版 `compact-checkpoint` 分隔条**：
  - 保留 `MessageSegment` 中原有的 `kind: "compact-summary"` 与 `CompactSummaryBlock`（含 `CompactedOriginals`「加载被压缩的原始消息」）不动，专门渲染旧库遗留的 `StoredMessage(role === "compact-summary")`；
  - 新增 `kind: "compact-checkpoint"` 渲染轻量居中分隔条（如「上下文已压缩（手动）」或「上下文已自动压缩」，默认单行折叠，点击用 `useCollapseState(\`checkpoint-\${id}\`, false)` 展开结构化摘要卡片，**绝不渲染**旧版「加载被压缩的原始消息」按钮，因为原始消息本来就在检查点上方正常展示！）。
- **自动压缩运行期状态指示（票 03）**：
  - `packages/desktop/src/tasks/live-tasks.ts` + `packages/desktop/src/shared/ipc.ts`（`TaskActivity`）+ `packages/ui/src/lib/live-task.ts` + `packages/ui/src/components/MessageStream.tsx`：
  - 当回合内进入第二层自动压缩模型请求时，发射阶段事件（如 `{ type: "auto-compact-start" }` / `{ type: "auto-compact-finished", checkpoint? }`，并在 `live-tasks.ts` 的 `TaskActivity` 中维护 `autoCompacting?: boolean` 以便切换任务回来也能恢复阶段文案）；
  - `MessageStream.tsx` 底部 `data-testid="running-indicator"` 内的 `data-testid="running-label"` 在 `autoCompacting` 为真时显示 `"正在自动压缩上下文…"`（平时显示 `"运行中"`），右侧 `<RunningElapsed startedAt={props.runStartedAt} />` 保持同一回合起始时间连续跳动不重置！

### 5.4 `SettingsPage.tsx` 与设置搜索索引 `SettingsLayout.tsx`

- **文件**：
  - `packages/ui/src/pages/SettingsPage.tsx`（`ExecutionSettingsBody`、`SettingsPage`，grep `data-testid="execution-settings"`）
  - `packages/ui/src/pages/SettingsLayout.tsx`（`const settingsSearch` 中的 `execution` 数组，grep `execution: [`）
  - `packages/ui/src/lib/execution-settings-form.ts`（表单输入纯函数校验）
- **同步陷阱**：
  - `SettingsLayout.tsx` 的 `settingsSearch.execution` 每一项格式为 `[标题, 关键词串, controlId]`，点击搜索结果时会聚焦并滚动到 DOM 上 `id={\`setting-\${controlId}\`}` 的表单控件！
  - 当前 `SettingsLayout.tsx` 中已有：
    - `["压缩保留对话轮数", "compact 历史 摘要 上下文", "compact-keep"]` → 对应 `id="setting-compact-keep"`
    - `["上下文告警阈值", "窗口 token 百分比 提示", "context-warning"]` → 对应 `id="setting-context-warning"`
  - **票 02 修改 `SettingsPage.tsx` 时必须同步更新 `SettingsLayout.tsx` 的 `settingsSearch.execution`**：
    1. 新增「启用自动压缩」开关条目（例如 `controlId = "auto-compact"`，配 `id="setting-auto-compact"` 与 D 语言复选框样式，关键词覆盖 `"自动压缩 auto compact 上下文 摘要 开关"`）；
    2. 更新阈值项标题与关键词（如「自动压缩触发阈值」/ 说明关闭自动压缩时作为告警阈值，保留或同步 `id="setting-..."` 与 `data-testid`）；
    3. 更新「压缩保留对话轮数」的辅助说明文案（说明与动态 token 预算协同作为软上限）。

---

## 6. 测试基建、E2E 脚本与仓库静态门禁检查

### 6.1 单元测试体系与常用夹具

- **运行命令**（遵循 `AGENTS.md`：直接运行取退出码，不接 `| tail` 管道）：
  - 全仓类型检查：`pnpm typecheck`
  - 单包或全仓单测：`pnpm --filter @codexlike/agent-core test`、`pnpm --filter @codexlike/desktop test`、`pnpm --filter @codexlike/ui test`、或全仓 `pnpm test`
- **`packages/agent-core/tests/` 关键参考测试**：
  - `tests/task/compact.test.ts`：`MockLanguageModelV4`（来自 `"ai/test"`）双通道样板——`doStream` 服务常规 `streamText` 对话/工具轮，`doGenerate` 服务 `generateText` 压缩摘要请求；`memoryStore()` 基于 `createSqliteTaskStore(":memory:")`；注意其中断言旧硬门槛（`不超过最近 3 轮`）、旧 `compactedMessages` 归档及中断写假消息的旧用例需在票 01 按新契约升级。
  - `tests/task/sqlite-store.test.ts`：SQLite 持久化、级联删除（`removeTasks` / `removeProject`）、`createTaskSearch` 搜索行为与旧库迁移测试。
  - `tests/proposed-plan.test.ts`：`latestProposedPlan` 有效性边界测试。
  - `tests/task/agent-task-tools.test.ts`、`tests/task/agent-task-images.test.ts`、`tests/tools/result-snapshot-budget.test.ts`：工具多轮循环、图片 `ToolResultPart`、`tool_result_snapshots` 与 `read_tool_result` 测试样板。
  - `tests/task/subagents.test.ts`：子代理并发、工具循环、独立模型与中断测试样板。
  - `tests/task/goal.test.ts`、`tests/task/goal-continuation.test.ts`、`tests/task/goal-guardrails.test.ts`：目标模式与 `verifyGoal` prompt 构造测试样板。
- **`packages/desktop/tests/` 关键参考测试**：
  - `tests/tasks/status.test.ts`：`buildTaskStatus` 用量与上下文估算测试。
  - `tests/execution/agent-settings-store.test.ts`、`tests/execution/agent-settings-ipc.test.ts`：`AgentSettings` 读写、默认值与非法输入校验测试。
  - `tests/tasks/implement-plan-ipc.test.ts`：计划模式 `implementPlan` IPC 校验测试。
  - `tests/tasks/goal-continuation-ipc.test.ts`、`tests/tasks/goal-controls-ipc.test.ts`、`tests/tasks/goal-harness.ts`：宿主层目标模式编排与忙时拦截测试。
  - `tests/tasks/notification-outcomes-ipc.test.ts`：后台通知触发边界测试（验证压缩不误发通知）。
  - `tests/tasks/search-ipc.test.ts`：侧栏搜索 IPC 测试。
- **`packages/ui/tests/` 关键参考测试与双环境纪律**：
  - **SSR / 无 `window` 静态渲染纪律**：部分 UI 测试无 `// @vitest-environment jsdom` 头，直接在 Node 环境下使用 `renderToStaticMarkup`（如 `tests/execution-settings-ui.test.tsx`、`tests/popover-family-ui.test.tsx` 等）。组件与 Hook 顶层渲染期访问 `window` / `document` 必须判空（`typeof window !== "undefined"`）或放在 `useEffect` 内！
  - `tests/browser-stub.test.ts`：强校验 `browser-stub.ts` 覆盖 `IPC` 全部命名空间与方法。
  - `tests/slash-command-actions.test.ts`、`tests/composer-menu.test.ts`：斜杠命令解析、忙时反馈与 `/status` 文本格式化测试。
  - `tests/context-warning-settings.test.ts`：上下文告警评估纯函数测试。
  - `tests/execution-settings-ui.test.tsx`、`tests/settings-page-ui.test.tsx`、`tests/settings-d-language.test.tsx`、`tests/settings-layout-ui.test.tsx`：设置页渲染、交互保存与 D 设计语言样式守护测试。
  - `tests/proposed-plan-stream-ui.test.tsx`、`tests/message-rendering-ui.test.tsx`、`tests/turn-view.test.ts`、`tests/task-view.test.ts`、`tests/final-text-only.mjs`：消息流分段、回合分组、`<proposed_plan>` 实施按钮与「只看正文」过滤测试。

### 6.2 Electron E2E 脚本与 Mock Provider 协议细节

- **运行前置纪律（`AGENTS.md`）**：跑任何 Electron E2E 前**必须先执行全仓 `pnpm build`** 确保生产产物最新。
- **核心 E2E 文件**：
  - `packages/desktop/e2e/helpers.mjs`：`launchApp`、`closeApp`、`startMockProvider`、`createProfileInSettings`（支持直接填 `contextWindowTokens` 配置小窗口模型以快速触发自动压缩！grep `provider-model-window-`）、`createMockProfile`、`prepareDraft`。
  - `packages/desktop/e2e/compact.mjs`（`pnpm test:e2e:compact`）：现有 `/compact` E2E！注意该脚本目前断言了旧版“历史仅 1 轮不可压缩报错”、“压缩后旧消息被移出主消息流并点 `compact-load-originals` 分页加载”、“压缩期间输入框禁用”、“中断后出现 `压缩已中断，原有历史已保留。` 助手气泡”等旧行为——**票 01 改动了这些交互面后必须同步更新 `e2e/compact.mjs` 并实跑通过（票 05 再扩展完整自动压缩与目标模式 E2E）**！
  - `packages/desktop/e2e/goal-stub.mjs` 与 `e2e/goal-continuation.mjs`：
    - **E2E Mock 分流关键陷阱**：
      1. `compactHistory` 使用 `generateText`，发出的 `/chat/completions` 请求体为**非流式**（无 `"stream": true`，且无 `tools`），mock server 必须像 `e2e/compact.mjs` 那样检测 `parsed.stream !== true` 并用 `ctx.respondJson({ id, object: "chat.completion", choices: [{ index: 0, message: { role: "assistant", content: summary }, finish_reason: "stop" }], usage })` 应答（若误调 SSE `ctx.textRound` 会导致 SDK JSON 解析失败）！
      2. 在使用 `goal-stub.mjs` 的 `startGoalMockProvider` 时，`isGoalVerificationRequest(bodyText)` 默认把**无 `tools` 且文本含 `"[goal-verification]"` 或中文 `"完成判定"`** 的请求全都路由进 `verdict` 线！如果目标模式的对话内容里恰巧出现 `"完成判定"` 四个字，非流式无 `tools` 的自动压缩摘要请求就会被 `goal-stub.mjs` 误判成 `verdict` 请求！因此票 05 编写目标模式 + 自动压缩 E2E 时，要么避免测试对话文本包含 `"完成判定"` 字样，要么传入精确匹配 `"[goal-verification]"` 的 `isVerdictRequest`（或让 `goal-stub.mjs` 排除带压缩系统提示词的请求），并在 `work` 线中按 `parsed.stream !== true` 识别并应答自动压缩摘要请求！
  - 其余关联 E2E：`e2e/task-search.mjs`、`e2e/export-markdown.mjs`、`e2e/final-text-only.mjs`、`e2e/plan-mode.mjs`、`e2e/input-queue.mjs`。

### 6.3 仓库三项静态门禁脚本（合入前必跑）

1. `pnpm check:e2e-locators`（`scripts/check-e2e-locators.mjs`）：
   - 扫描 `packages/desktop/e2e/*.mjs`：严禁根级 `window.getByRole(...)`；严禁裸 `window.getByText(...)`（除非链式带 `.first()` / `.nth(...)` / `{ exact: true }` / `.count()` 或位于 `filter({ has / hasNot })` 内）。E2E 一律优先使用 `data-testid`（`window.getByTestId(...)`）！
2. `pnpm check:e2e-scripts`（`scripts/check-e2e-scripts.mjs`）：
   - 若在 `packages/desktop/e2e/` 下新增任何非 helper 的 `.mjs` 场景文件，必须在 `packages/desktop/package.json` 与根目录 `package.json` 同步注册同名 `test:e2e:<name>` 脚本，且并入 `packages/desktop/package.json` 的 `test:e2e:all` 链！（若直接扩展既有 `e2e/compact.mjs` 和/或新增专门 E2E 文件，务必跑此检查确认。）
3. `pnpm check:adr`（`scripts/check-adr.mjs`）：
   - 校验全仓所有 `ADR NNNN` / `ADR-NNNN` 引用都在 `docs/adr/` 下有对应文件（`docs/adr/0047-non-destructive-compact-checkpoints-and-auto-compaction.md` 已就位）。

---

## 7. 分票速查清单（Tickets 01–05 关键防坑备忘）

- **Ticket 01（非破坏式检查点与手动压缩重构）**：
  - [ ] 新压缩绝不把旧 `messages` 置 `compacted = 1`、绝不删 `tool_calls`；旧库遗留 `role = "compact-summary"` + `compacted = 1` 保持只读兼容；新表若带 `task_id` 必加 `TASK_RELATED_TABLES`。
  - [ ] 宿主确定性活跃现场快照：读取 `update_plan` 时优先经 `tool_result_snapshots` 取未截断 `arguments`；读取存活终端优先走注入的 `terminalSessions.sessionsFor(taskId)` 回退 SQLite。
  - [ ] 删除 `agent-task.ts` 中断压缩写入 `"压缩已中断，原有历史已保留。"` 假消息的分支。
  - [ ] 放开 `WorkspacePage.tsx` 在 `compacting` 期间对普通消息入队的禁用锁死，保证压缩期间可提交普通消息入队并在压缩完成后自动排空。
  - [ ] 确保检查点段不会在 `proposed-plan.ts` 或 `MessageStream.tsx` 的 `proposalMessages` 中误清空 `<proposed_plan>` 的 `implement-plan` 按钮，并在 `turn-view.ts` `isHideableSegment` 中返回 `false` 以在「只看正文」模式下常驻可见。
  - [ ] 检查 `search.ts` 非错误消息过滤、任务导出按时间线含检查点前后完整内容、以及同步更新 `e2e/compact.mjs`。
- **Ticket 02（统一上下文用量、执行设置与输入栏一键压缩）**：
  - [ ] 统一上下文用量计算函数（`inputTokens` 锚点 + 锚点后增量估算；压缩后重置旧锚点；`compact`/`verifyGoal` 请求不覆盖主对话锚点），底栏与 `/status` 同源。
  - [ ] `AgentSettings` 增加 `autoCompactEnabled: boolean`（旧 JSON 缺省回退 `true`），同步更新 `browser-stub.ts`、`SettingsPage.tsx`、`SettingsLayout.tsx`（`settingsSearch.execution` + `id="setting-..."`）及所有 `AgentSettings` 测试 fixture。
  - [ ] 告警 Toast 仅在 `autoCompactEnabled === false` 达阈值、或刚压缩完仍 ≥ 阈值时提示。
- **Ticket 03（主任务两层自动压缩与运行期反馈）**：
  - [ ] 第一层微压缩按 `toolRoundId` 保留最近 `N` 个工具轮次完整输出，更早轮次折叠为存根（有 `saved` 快照带 `ref`，失败快照给头尾预览不编造 `ref`，剥离二进制 `file` 图片块，保持 `providerCallId` 100% 成对）。
  - [ ] 第二层回合前与工具轮次间压缩：保留后缀绝不拆散任何 `assistant(tool-call)` 与 `tool(tool-result)` 配对；回合内检查点归入当前 `turnId` 落在对应工具轮次之后；单回合上限保护（避免死循环重试）与失败降级放行；运行底栏切换 `"正在自动压缩上下文…"` 且计时连续、不发系统通知。
- **Ticket 04（子代理静默两层自动压缩）**：
  - [ ] 使用子代理自身 `resolveContextWindowOf(resolved.profile, resolved.model)` 窗口与实时执行设置。
  - [ ] 仅更新子代理内存 `messages: ModelMessage[]`；`subagent_messages` / `subagent_tool_calls` 原样保留；活跃现场快照仅含子代理自身 `update_plan` 与进展（不混入主任务终端/计划）；摘要 token 记入 `"subagent"` 桶；绑定父子 `AbortSignal`；零主任务检查点事件与零通知。
- **Ticket 05（目标模式自动压缩协同与端到端回归）**：
  - [ ] `verifyGoal`（`manager.ts` + `verifier.ts`）有检查点时注入“目标原文 + 最新检查点摘要 + `retainedFrom` 以来消息与有界工具证据”，保留 `[goal-verification]` system 锚点。
  - [ ] 同步更新 `slash-command-actions.ts` 与 `task-ipc.ts` 目标进行中拦截手动 `/compact` 的说明文案。
  - [ ] E2E 注意 `generateText` 压缩请求为非流式 JSON（`ctx.respondJson`）以及 `goal-stub.mjs` 中 `"完成判定"` 关键字分流规则；合入前执行 `pnpm build`、相关 E2E 与 `pnpm check:e2e-locators` / `pnpm check:e2e-scripts` / `pnpm check:adr`。
