# 03：终端增量精简后仍能补读原次输出

**Status:** done

**What to build:** agent 跟踪终端会话时，消息流继续以按轮聚合的锚点显示读取过程；模型收到有界增量摘要，需要时补读同次原始增量，重启后仍可回看。

**Blocked by:** 01：命令结果从单行摘要到原次详情。

**Context:** 开工先读 ../spec.md 和 ../notes.md；沿用 ADR 0033 的会话所有权、水位、标记行和终端快照语义。结果快照不能替代或重置 manager 的增量水位。

- [x] terminal_read 在消费增量后、工具层 30000 字符截断前保存本次可用输出；模型结果不超过 8 KiB。
- [x] 单次长增量通过结果快照分页还原，补读不再调用 manager.read、不吞后续增量；原读取只执行一次。
- [x] 来源数据已被环形缓冲覆盖时显示真实丢失状态，不将快照宣称为完整终端历史。
- [x] terminal_read 仍按轮聚合，空读仍诚实计数，展开后可访问每次结果的分页详情，不退回逐条大卡。
- [x] spawn_terminal、terminal_write、terminal_kill 的参数、回执和失败信息遵守共用精简规则，保留原所有权与审批语义。
- [x] 重启/归档后的原次结果仍可读，不依赖 64 KiB 终端终态快照补回内容；原有终端右栏入口保持可用。
- [x] 可控终端端口的长增量、水位回归与真实持久化测试通过；实跑 terminal 与 terminal-restart 相关 e2e。

## Comments

完成：实现并集成 `8fb160e`，已包含 04。正常 hooks 全部通过：2344 passed / 1 skipped，lint 仅 9 条既有 warning；合并 04 后终端核心 83 测试、UI 聚合 15 测试通过，提交后新鲜 dist 的 terminal / terminal-restart e2e 均 exit 0。85 KiB 增量精确分页恢复，真实默认回填 <7500 字节（较旧结果减少 >75%），补读不消费后续水位；真实 SQLite 重建、归档及 Electron 重启保留 >64 KiB 详情，来源环形缓冲丢失如实标明。PTY 清理仍打印 AttachConsole failed，但断言与退出码通过，未调整无关路径。

01 衔接（`8692f22` / `5a8311f`）：工具声明 `resultSnapshot: true`，在工具原显示截断前返回 `captured: { output, completeness: "complete" | "source-limited", sourceNote? }`；主任务的 `startToolResultCapture` / `captureToolResult` 自动保存，来源已丢失要用 source-limited 如实说明。`read_tool_result({ref, offset})` 为 UTF-8 字节分页，不执行原工具、不建快照链。原次详情入口 `tasks.toolResultDetails(taskId, hostCallId, offset?, field?)` 与 `ToolDetailsBody` 已支持按需参数/输出分页；聚合终端锚点需接此入口而保持按轮归属。快照独立表不随 Compact 清理。

完成后向 05 补充子代理终端调用与结果身份的接入要求，向 06 补充终端证据摘要中可依赖的状态字段。

实施编排：集成分支 codex/tool-result-compact，起点 97dafe350c193ba6b106ccac985cbca4172251b0；按 Blocked by 推进，每票独立 worktree 与 TDD，验收完成后逐项勾选并置 done。
