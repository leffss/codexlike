# Notes：工具内容精简与结果快照

## 实施记录（2026-11-28）

- 集成分支：`codex/tool-result-compact`，起点 `97dafe350c193ba6b106ccac985cbca4172251b0`。
- 按 `01 → (02、03、04) → 05 → 06` 的阻塞关系推进；每票独立 worktree、TDD，完成后由 merger 子代理合入。
- 验收继续使用规格已确认的真实模型请求、持久层重建和 Electron e2e 三处边界；以下探索现状保留为实施前对照。
- 起点基线：`pnpm test` 通过（211 个测试文件，2334 通过、1 跳过）；`pnpm typecheck` 通过；`pnpm lint` 通过（0 error、9 条既有 Fast Refresh warning）。
- 01 已合入 `5a8311f`（实现 `8692f22`）：全量 2340 passed / 1 skipped，process-segments、browser e2e 通过；98356 字节捕获，默认回填由 45092 降至 4350 字节（约 90.35%）。具体 API 衔接已落 02/03/04 Comments。
- 04 已合入 `acd7549`（实现 `034710d`）：全量 2342 passed / 1 skipped，MCP 默认单行、分页、失败原因、重启与调用计数 e2e 通过；112583→4387 字节（约 96.1%）。共享参数预览对长计划的兼容审计要求已落 05 Comments。
- 03 已合入 `8fb160e`：全量 2344 passed / 1 skipped，合并 04 后 terminal / terminal-restart e2e 通过。85 KiB 增量分页恢复，实际模型结果 <7500 字节、较旧口径减少 >75%，水位、来源丢失、>64 KiB 持久恢复及退出码证据均已验证。
- 02 已合入 `c165e5f`：全量 2352 passed / 1 skipped（进程级单 worker，未改配置/超时），提交后 browser / acceptance / changes e2e 通过；网页实际捕获 174061 字节、模型回填 4343 字节，按旧正文预览口径减少至少 91.5%。4000/8192 严格预算、中文错误和超长行扫描边界已修复。前沿进入 05。
- 05 已合入 `94ead4f`：全量 2354 passed / 1 skipped；子代理文件 74492→938 字节、委派报告 156078→4348 字节，分页与重启还原通过。长计划、专用面、保存失败相关 e2e 通过；06 接手完成判定及 Compact 后历史回看。
- 06 已合入 `53b050c`（实现 `6abc859`）：全量 2361 passed / 1 skipped，相关 goal/history/restart、Compact、子代理、终端、浏览器、MCP、审批与中断 e2e 通过。真实 HTTP 判定请求同一新记录旧算法 6456→新实现 5740 字节（约 11.1%）；特制旧原始参数的 provider prompt 106408→5481 字节（约 94.85%，不是正常新记录 HTTP 收益）。详见 06 Comments。
- 集成代码审查以 `97dafe3` 为固定点，Standards 轴无文档硬违规，指出用输出文案反推保存故障的判断性 Primitive Obsession；Spec 轴指出最终保存失败遗留的运行中空快照在 Compact 后可伪装完成，另要求明确显式 read_file limit 后的未采集范围。集中修复 `393e188`：类型化保存状态、pending/complete 快照、旧空输出兼容与来源说明；全量 2367 passed / 1 skipped，相关 e2e 复跑。process-segments 在此非交互桌面的 OS 剪贴板不可用时按仓库既有先例显式跳过剪贴板读回，其他断言继续执行。
- 最终集成复跑 tool-result-specials 首次发现旧 bundle：原 pre-commit 先构建 desktop/UI、后续 typecheck/test 又重建 agent-core dist，根目录 Electron e2e 因而读到旧的状态投影，表现为计划行缺保存故障。按 agent-core→desktop→UI 重建后 tool-result-specials 与 process-segments 均 exit 0；pre-commit 改为最后构建 desktop/UI，并在 e2e 启动前核对 agent-core dist 与两侧 bundle 新鲜度，防止无报错验证旧代码。

调查日期：2026-11-28。供 spec 与各实施票复用；以下均为本轮只读核对的现状，不是已实施方案。定位用符号名与 rg，避免依赖行号。

## 已确认的产品决策

- 主任务、子代理、全部内置工具和 MCP 一并覆盖；界面显示和模型上下文都精简。
- 运行中也默认单行，失败显示短原因，点击查看详情。
- 规则精简，不额外调用模型；省略内容以原次结果快照按需分页取回。
- 快照随任务持久保留，重启与归档可查看，实际任务数据永久删除时清理。
- 旧记录无法补回已经丢失的内容。
- 验收边界为真实模型请求、界面交互、持久化后的读取；用户已确认。

## 数据与执行入口

- `packages/agent-core/src/tools/types.ts`：`ToolResult` 与 `ToolCallRecord` 目前只有已截断 output；不要把它误认为原始完整结果。
- `packages/agent-core/src/task/agent-task.ts`：`toolResultOutput` 负责文本/图片回填；搜索 `executed.output`、`resultParts`、`deferredDelegations` 查看保存、事件、普通回填及委派报告延迟回填四个入口。新策略应维持图片附件和审批后实际执行状态。
- `packages/agent-core/src/task/subagent.ts`：搜索 `executed.output` 与 `type: "tool-result"`；子代理是独立回填入口，不会自动经过主任务的 toolResultOutput。
- `packages/agent-core/src/task/types.ts`：`SubagentToolCallRecord`、`TaskEvent`；子代理过程记录与主任务工具记录分别存储。
- 普通回合在 pending 中累积工具往返；回合结束保存正文，下一用户回合不把 tool_calls 整体重建进上下文。不要为了本需求更改这一恢复语义。
- 工具调用记录的 id 是宿主调用实例 ID，provider ID 可跨生成轮重复；参考现有 agent-task-tools/subagents 测试中的重复 ID 场景，检索引用须关联宿主身份。

## 已有截断与采集边界

- `tools/read-file.ts`：`createReadFileTool` / `boundedOutput`，默认 2000 行、输出 128 KiB、扫描 8 MiB；支持 offset/limit，但重读得到的是当前文件而非原次快照。
- `tools/grep.ts` / `tools/glob.ts`：默认最多 100 匹配（每行 500 字符）/200 路径。先区别显示截断与停止采集，再决定快照能补读什么。
- `tools/terminal.ts`：`createTerminalTool` 的 maxOutputLength 默认 30000 字符，旧结果保头；命令可能有副作用，禁止拿重跑当补读。
- `tools/terminal-sessions.ts`：`formatReadOutput` 的尾部 30000 字符截断发生在 manager.read 消费增量水位之后；必须在此截断前捕获本次数据。
- `terminal/manager.ts` / `terminal/types.ts`：manager.read 推进会话读取水位，内存环形缓冲 1 MiB、终态快照 64 KiB。结果快照与终端终态快照是不同概念。
- `browser/tools.ts`：browser_read 旧结果保前 30000 字符。`tools/web-search.ts` 默认 5、最多 10 条，拼接标题、URL、snippet。
- `mcp/manager.ts`：`contentToOutput` 将 text content join，无统一文本上限；当前不支持的 MCP 媒体能力不在本需求内。

以上路径相对 `packages/agent-core/src/`。核对可执行 `rg -n 'slice|maxOutputLength|boundedOutput|formatReadOutput|contentToOutput' packages/agent-core/src`，优先按目标文件缩小范围。

## 持久层与宿主桥

- `packages/agent-core/src/task/persistence.ts`：`TaskPersistence` / `createSqliteTaskStore`；tool_calls 与 subagent_tool_calls 分表；迁移先例搜索 PRAGMA table_info。
- `replaceHistory` 在 Compact 时按时间清理 tool_calls。新快照不能跟着历史裁剪丢失，也不能依赖已经删除的调用行才能做归属校验。
- `removeProject` 显式逐表删除项目关联任务数据，不能只依赖数据库 foreign_keys 开关；新增快照要接入这些清理路径。
- `packages/desktop/src/shared/ipc.ts` / `src/tasks/task-ipc.ts`：类型化详情读取桥；现有 `tasks.toolImage(taskId, toolCallId)` 可参考调用身份与按需读取形态，不直接复用图片路径协议。
- `packages/desktop/src/tasks/live-tasks.ts` 与 `packages/ui/src/lib/task-view.ts`：事件与恢复投影。避免将全量快照放进任务初始载荷或每次事件。

## UI 与特殊工具

- `packages/ui/src/components/ToolCallCard.tsx`：主任务与子代理共用卡；`useCollapseState` 目前以 running 为默认展开值，保留手动记忆。
- `ToolDetailsBody.tsx`：现为完整 arguments JSON 与 output 的 pre，只限滚动高度，不限制实际文本载荷。
- `packages/ui/src/lib/tool-summary.ts`：`summarizeToolCall`，现为工具参数的 60 字符摘要，不含结果信息；不要误认为模型摘要器。
- `terminal-read-view.ts` 与 terminal read 专用渲染遵守 ADR 0033 的按轮聚合，不能接入后又逐次成卡。
- 计划、子代理、终端已有标记行与右栏；按已有入口补详情能力，保持 ADR 0020/0033/0034 的信息归属。
- 新默认开合仅改通用工具卡；ADR 0015 中思考、正文、时序与分组约定仍适用。实现落地时更新对应约定和根术语表的过程段描述。

## 完成判定与测试先例

- `packages/agent-core/src/goal/verifier.ts`：`buildGoalVerificationPrompt` 原样包含每条 arguments，output 每条截前 4000 字符；`requestGoalVerdict` 不带工具。不能只把输出替换为不可读取的引用。
- Agent Core：`tests/task/agent-task-tools.test.ts`（脚本模型/实际下一次 prompt）、`subagents.test.ts`（独立请求与重复 ID）、`sqlite-store.test.ts`、`resume-equivalence.test.ts`、`terminal-sessions-persistence.test.ts`、`goal.test.ts`。
- 工具：`tests/tools/read-file-budget.test.ts`、`terminal.test.ts`、`terminal-sessions.test.ts`、`tests/mcp/mcp-task.test.ts`、`tests/mcp/mcp-manager.test.ts` 与 fake-mcp-server。
- UI：`packages/ui/tests/tool-view.test.ts`、task-view 与子代理/终端相关测试。可用 `rg --files packages/ui/tests` 验证具体组件测试位置。
- Electron e2e：`packages/desktop/e2e/process-segments.mjs` 当前明确等待运行中工具的展开输出，必须更新；`helpers.mjs` 的 `startMockProvider` 支持观察真实请求，`launchApp` 提供隔离数据目录；另有 mcp/subagent/terminal/restart 场景。
- 文档阶段不跑全量代码测试；实施时各票自行验证完整切片，遵守 AGENTS.md 的构建新鲜度和 e2e 门槛。新 worktree 先 pnpm install --frozen-lockfile。

## 已发布实施票

用户于 2026-11-28 确认六票粒度与依赖，正式票已发布到 issues/，初始状态均为 ready-for-agent。01 建立命令的完整路径；02/03/04 在 01 后可分别推进；05 使用共用路径接入子代理，依赖 02/03/04；06 在 05 后统一完成判定、历史兼容与文档收口。当前可执行前沿只有 01。

| 票                                             | 交付内容                           | 阻塞票     |
| ---------------------------------------------- | ---------------------------------- | ---------- |
| [01](issues/01-command-result-snapshot.md)     | 命令结果摘要、快照、分页读取与恢复 | 无         |
| [02](issues/02-file-search-browser-results.md) | 文件、搜索与浏览器结果精简         | 01         |
| [03](issues/03-terminal-read-snapshots.md)     | 终端增量结果精简与补读             | 01         |
| [04](issues/04-mcp-result-fallback.md)         | MCP 与未知工具有界结果             | 01         |
| [05](issues/05-subagent-tool-results.md)       | 子代理工具与委派报告统一接入       | 02、03、04 |
| [06](issues/06-goal-evidence-and-legacy.md)    | 完成判定、历史兼容与生命周期收口   | 05         |
