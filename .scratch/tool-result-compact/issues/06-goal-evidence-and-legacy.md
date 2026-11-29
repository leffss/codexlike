# 06：完成判定与历史回看使用有界工具证据

**Status:** done

**What to build:** 目标模式读取历史工具记录时不会重新灌入大段参数或原始输出，仍能看到决定成败的证据；旧任务继续可回看，快照在重启、Compact 与删除等完整生命周期中符合已确认约定。

**Blocked by:** 05：子代理工具与委派报告统一精简。

**Context:** 开工先读 ../spec.md 和 ../notes.md 及各票 Comments。保持 ADR 0035 完成判定无工具、证据不足不通过的协议，复用共用精简策略而非另起一套模型摘要。

- [x] 完成判定请求中工具参数为有界摘要、输出遵守不高于既有上限的精简预算，实际请求不出现写入内容/补丁全文/全量快照的重复注入。
- [x] 判定器直接获得错误、退出码及关键证据；不能只给不可打开的引用，省略或捕获不足不能被当作已完成的证明；判定请求仍不带 tools。
- [x] 旧记录没有快照时按已有 output 安全展示，保留既有截断提示，不补造历史详情；新旧任务混合恢复可用。
- [x] 所有工具族和主/子执行入口均已审计覆盖，短结果不受无谓压缩，截图附件、审批与中断没有回归。
- [x] 快照在归档、重启和 Compact 后可按有效引用读取，永久删除相关任务数据时清理；任务恢复不自动把工具历史加入普通模型上下文。
- [x] 使用固定长内容夹具记录实际请求前后体积、字符/UTF-8 字节与可用 token 估算，区分每次默认回填收益和模型主动补读成本。
- [x] 实跑受影响的 goal/history/restart 及前置票涉及的 e2e，完成全量单测与类型检查；各检查直接运行取退出码。
- [x] 落地结果与 ADR 0015、根术语表过程段描述及新架构决定保持一致，保存可复核的验收证据。

## Comments

审查后补强（`393e188`）：完成判定按类型化保存状态区分旧记录无快照和新记录详情保存失败；显式 read_file limit 后有剩余文件时标注未采集行不能从本次快照恢复。全量 2367 passed / 1 skipped；tool-result-specials、subagents、subagent-work-plan、subagent-recovery、commands、compact、goal-evidence、process-segments、terminal-restart e2e 已复跑。当前非交互桌面的 OS 剪贴板探针写入后读回空串，process-segments 按 terminal-sessions 既有先例显式跳过该环境的 OS 读回断言；剪贴板可用时仍严格校验复制原文。

完成：实现 `6abc859`、真实 HTTP 判定请求 e2e `53b050c` 已合入。正常提交 hooks 通过：agent-core 810、desktop 694（另 1 跳过）、UI 857；build/typecheck/lint/ADR/e2e 定位器检查通过。goal、goal-continuation、goal-controls、goal-restart、compact、subagents、subagent-work-plan、subagent-legacy-record、terminal、terminal-restart、process-segments、browser（截图）、mcp、tool-result-specials、approvals、interrupt、acceptance、changes 及 goal-evidence e2e 均直接运行通过。interrupt 旧文本定位器多命中已修正并复跑；goal-controls 在重建新鲜 UI dist 后通过。真实 SQLite 的 replaceHistory→重启测试验证父 spawn 行被 Compact 裁掉后仍能按稳定引用取报告，UI 恢复测试验证新旧混合记录；目前未增加一条把这两步连在一起的 Electron e2e。

请求体口径：`packages/desktop/e2e/goal-evidence.mjs` 的真实 Electron→HTTP stub 使用 91000 字符写入参数、140020 字节命令输出；同一新落库记录按旧判定算法重建为 3211 字符/6456 UTF-8 字节，新 HTTP 判定请求为 2853 字符/5740 字节，约减少 11.1%，字符/4 粗估约 803→714 tokens。新请求无 tools、无写入全文，直接保留 ERROR 与退出码 7，默认补读 0。`packages/agent-core/tests/task/goal.test.ts` 另用特制旧记录原始参数夹具测 provider prompt 序列化 106408→5481 字节（约减少 94.85%）；它不是正常新记录的 HTTP 收益。主动补读同一快照为 11 页，序列化响应合计 74174 字节，每页不超过 8 KiB，完整还原；只有主动读取才产生这部分成本。前置票各自记录默认工具回填超过 75% 的收益。

05 衔接（`94ead4f`）：子代理输出与延迟委派报告都走 `projectToolResult`，保留 isError、真实错误/退出码、sourceNote；长计划参数投影为 `_preview.plan` 的状态/current/next，精确 steps 仅在快照参数。判定器不得把非数组 steps 误当完整计划。专用原次详情入口 `original-tool-details-toggle`，仍沿计划/报告原归属。`subagents.tool_call_id` 与 `subagent_tool_calls.snapshot` 是可选迁移字段；旧委派匹配按 task 文本回退。生命周期特别验证 Compact 裁掉父 spawn 工具行后的有效引用与历史呈现：稳定 parent toolCallId 保留，但 UI 的父报告/快照元数据目前仍由 spawn 行派生，06 需处理或明确证明有效详情仍可访问。

共用投影兼容注意：当前 `projectToolResult` 在 info 缺失时把长结果省略解释为「操作已执行但详情保存失败」，这是 capture 保存故障分支的语义。完成判定用于旧记录无快照时不能因此伪造保存故障，也不能制造可打开引用；请把历史无快照、来源未采集、投影省略/保存失败区别表达。判定器无 tools，仍须直接给有界关键证据和不足说明，不能依赖 read_tool_result 指令补齐。

03 衔接（`8fb160e`）：`TerminalReadResult` 新增可选 exitCode / signal，退出码未知会明确打印「未知」，不能据 exited 状态推断成功。完成判定可依赖退出状态、实际退出码证据及 source-limited/sourceNote；终端原次详情独立于 64 KiB 终态快照，已验证 >64 KiB 持久恢复。

集成检查注意：01 关单文档提交的第一次完整 hooks 在 `goal-ipc.test.ts` 命中随机端口 4190，Node fetch 返回 `bad port`。`tests/tasks/mock-server.ts` 的 BAD_PORTS 尚未含 4190（同类列表还在 agent-core browser safe-port 与 desktop e2e helpers）；同一 goal-ipc 11 测试单独复跑通过，随后文档提交正常 hooks 通过（`c7a32c0`）。此为已定位的测试端口偶发问题，最终检查若再次命中应补齐实际禁用端口，不能误判业务回归或吞退出码。

本票交付实际可观察的完成判定输入与历史回看行为，不是仅补测试的集成占位票。各前置切片必须已自行验证可用。

实施编排：集成分支 codex/tool-result-compact，起点 97dafe350c193ba6b106ccac985cbca4172251b0；按 Blocked by 推进，每票独立 worktree 与 TDD，验收完成后逐项勾选并置 done。
