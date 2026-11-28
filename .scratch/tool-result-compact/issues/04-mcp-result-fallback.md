# 04：MCP 与未知工具结果有界且可追溯

**Status:** done

**What to build:** 主任务调用输出很长或格式未知的外接工具时，消息流只显示清楚的调用摘要，模型结果受统一预算约束；用户和模型可以读取原次文本，不必再次调用外接服务。

**Blocked by:** 01：命令结果从单行摘要到原次详情。

**Context:** 开工先读 ../spec.md 和 ../notes.md；复用 MCP 工具注册和 01 的快照机制。既有非文本能力维持现状，本票不扩展 MCP 媒体协议。

- [x] MCP 当前支持的全部 text content 在展示截断前进入原次快照，不依赖服务名或固定参数 schema。
- [x] MCP 和未知工具统一走 8 KiB 模型预算；结构化预览失败时退回有界原文，不抛出摘要解析错误。
- [x] 摘要保留服务/工具身份、实际成功或错误状态和短原因；多块 text 顺序及原次详情可还原。
- [x] 按需取详情不再次调用 MCP，不重复副作用，服务断开后仍能读取已保存的原次结果。
- [x] UI 默认单行、失败原因、分页和重启回看可用；不将大参数 JSON 或输出全文塞入事件载荷。
- [x] 使用 fake MCP 服务验证原工具调用计数、长内容预算、错误与畸形 JSON；通过真实模型请求和 mcp e2e 验证整条路径。

## Comments

完成：实现 `034710d`，集成 `acd7549`。正常 hooks 通过 211 文件、2342 passed / 1 skipped（构建、类型检查、ADR、定位器、lint 均通过，9 条既有 warning）。MCP e2e 实测 112583→4387 字节（减少约 96.1%），默认单行、失败原因、全部分页、重启回看和单次外接调用均通过；真实 fake MCP 工具循环覆盖多文本、畸形 JSON、断开后读取、重复 provider ID、未知工具大参数及非递归读取。首次真实 Git 用例超时经隔离与正常 hooks 重试通过，未修改无关测试。

并行接入约定（02 开工反馈）：02 将给 `projectToolResult` 增加可选第 4 参数 `toolName`，并改进 `previewToolArguments` 的稳定对象优先次序。04 若需修改同文件，保持这些接口兼容；合并时一并保留按类型选证据及未知格式兜底。

01 衔接（`8692f22` / `5a8311f`）：共用 `tools/result-snapshot.ts` 中 `startToolResultCapture` / `captureToolResult` 已接主循环。工具 `resultSnapshot: true` 会在运行前保存参数、事件只传有效有界预览；返回 `captured: { output, completeness, sourceNote? }` 提供显示截断前内容。`projectToolResult(output, info?, budget?)` 提供通用有界证据；本票补未知工具兜底，注意同时约束未声明 resultSnapshot 的未知工具参数事件和结果，不覆盖 read_tool_result 的非递归豁免。详情 IPC 和共用卡分页已经可用；MCP 可复用无需另起存储。若与 02 扩展投影入口冲突，保留其按类型证据和本票的未知类型兜底。

完成后向 05 补充 MCP/未知类型结果的统一入口与 fallback 行为，避免子代理重新走无界文本 join。

实施编排：集成分支 codex/tool-result-compact，起点 97dafe350c193ba6b106ccac985cbca4172251b0；按 Blocked by 推进，每票独立 worktree 与 TDD，验收完成后逐项勾选并置 done。
