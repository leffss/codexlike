# 05：子代理工具与委派报告统一精简

**Status:** done

**What to build:** 子代理调用各种工具时具备与主任务相同的精简、详情回看与按需补读能力；主任务接收最终委派报告时也有界且可追溯，子代理完整过程仍收纳在右栏。

**Blocked by:** 02：文件、搜索与浏览器结果按类型精简；03：终端增量精简后仍能补读原次输出；04：MCP 与未知工具结果有界且可追溯。

**Context:** 开工先读 ../spec.md 和 ../notes.md，检查各前置票 Comments。沿用 ADR 0020/0021/0023/0032 的子代理独立上下文、记录和右栏归属；共用主任务结果策略但接入子代理独立执行循环。

- [x] 子代理的文件、搜索、写入、命令、浏览器、终端、MCP 与计划结果全部通过共用策略，不另留无界回填分支。
- [x] 实际子代理下一次模型请求结果符合 8 KiB 预算；子代理可以分页读取自身原次结果且不会读取其他执行者/任务的私有快照。
- [x] 主任务 spawn_subagent 延迟回填的最终报告有界，长报告由主任务自己的调用快照补读；不自动注入子代理过程、思考或所有工具详情。
- [x] 右栏子代理工具默认单行、可见失败原因、手动开合记忆和分页详情可用，计划/委派说明的既有专用显示不重复成卡。
- [x] 并行子代理及跨生成轮重复 provider ID 不串快照；重启后仍能打开正确子代理的原次详情。
- [x] 子代理失败、中断、排队或落库故障不伪造结果完成状态，不通过重跑工具弥补保存失败。
- [x] 真实主/子模型请求、持久化和受影响的 subagent/recovery/work-plan e2e 验证通过。

## Comments

审查后补强（`393e188`）：运行中快照标 pending，最终保存成功才标 complete；最终 UPSERT 失败后保留参数详情但不能把空占位快照当子代理报告或补读引用。真实 SQLite UPDATE 故障→Compact→重启和旧版合法空报告回归测试覆盖；主/子工具保存故障改用类型化 `resultSaveStatus`，正常输出即使包含相同中文故障文案也不误报。

完成：`94ead4f` 已合入集成分支。实现者全量测试 2354 passed / 1 skipped；新增执行者隔离测试单独通过，typecheck/lint 通过。增强的 work-plan、subagents、subagent-recovery、subagent-interrupted、subagent-work-plan、subagent-legacy-record、process-segments、terminal 和 tool-result-specials e2e 通过。真实子代理 74492 字节文件结果回填 938 字节，原次分页含行号完整还原；156078 字节委派报告回填 4348 字节，重启后仍能分页读取。SQLite 真实写入故障下，通用卡、收起组、计划、终端聚合和委派均显示详情保存失败，同时保持原操作 isError 语义。

02 衔接（`c165e5f`，已含 03/04）：`projectToolResult(output, info?, budget?, {toolName, arguments, isError?})`，captureToolResult 已统一传上下文；子代理传自己的 executorId 即可。read_file 行数/扫描、grep 匹配上限提供 source-limited/sourceNote，glob 保存实际扫描全部路径，browser_read 保存完整当次正文。参数预览新增 `_preview.contentCharacters` / `_preview.patchChangedLines`，身份与目标有界，中文失败证据和较低预算分隔符开销已修正。05 可正式开始。

02 UI 衔接：`ToolCallCard.failureDetail` 可能把 `[工具…返回错误：target]` 身份头当成错误行，长 target 耗尽 200 字符后挤掉具体失败原因。收起行需优先真正错误/退出码，排除仅说明身份的头；不改快照/投影协议。委派恢复也需稳定调用身份，不能依赖精简后的 task 文本与原说明完全相等。

若无具体错误行，可用 `call.snapshot.sourceNote` 中的真实不足原因，例如 read_file 扫描达到 8 MiB 但未完成请求范围；不要让失败行仅显示通用「返回错误」身份头。

04 衔接（`034710d` / `acd7549`）：未知/MCP 工具无需声明 resultSnapshot，复用 `startToolResultCapture`、`captureToolResult`，子代理参数原文先保存、事件只传有界预览；只有 `read_tool_result` 豁免捕获。02 会统一 capture 内身份前缀与 projectToolResult 第四参数上下文，保持服务/工具身份、错误状态和预算。MCP 现有 contentToOutput 已保留全部 text 顺序，无需另一个存储或 join 入口。

03 UI 衔接：`SubagentRailPanel.tsx` 的 `ToolSequence` 把 calls 映射为 `ToolCallSegment` 时需同时透传 `snapshot`（现映射已有 taskId/id）；这样 terminal_read 聚合的 `ReadEntryDetails` 可复用 `ToolDetailsBody` 按需分页。03 四个终端工具都声明 resultSnapshot 并返回 captured，05 的 capture 两入口只需传正确 executorId，保持宿主调用 ID。

共用入口审计提醒：04 的兜底会让所有非 `read_tool_result` 调用保存快照并以 `previewToolArguments` 发事件/存工具行。`update_plan` 等专用呈现从 arguments 派生计划，长 steps 数组若变为「展开查看」会丢失计划状态；本票必须覆盖主/子长计划的真实事件→面板→恢复路径，保持既有归属且避免重复大参数。不能仅靠短计划夹具通过就认为无回归。

保存故障呈现也需核实：`captureToolResult` 在原操作成功而详情保存失败时保留 `isError: false`（实际执行结果不应被篡改），但通用卡若仍仅显示「完成」会藏起详情故障。主/子收起行应直接如实标记「操作已执行但详情保存失败」，不必展开才发现，也不得返回不可兑现引用或重跑源工具。

完成后向 06 补充共用投影中可供完成判定使用的证据字段、旧记录兼容入口和实际 UI 定位变化。

实施编排：集成分支 codex/tool-result-compact，起点 97dafe350c193ba6b106ccac985cbca4172251b0；按 Blocked by 推进，每票独立 worktree 与 TDD，验收完成后逐项勾选并置 done。
