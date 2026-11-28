# 02：文件、搜索与浏览器结果按类型精简

**Status:** done

**What to build:** 主任务读取文件、搜索路径/代码、修改文件及操作浏览器时，默认看到有意义的动作摘要；模型拿到保留定位信息的有界内容，省略部分可按原次快照取回。

**Blocked by:** 01：命令结果从单行摘要到原次详情。

**Context:** 开工先读 ../spec.md 和 ../notes.md，复用 01 的引用、投影和详情协议；不重新发明文件、搜索、浏览器各自的结果存储机制。

- [x] read_file、glob、grep、write_file、apply_patch、web_search 与全部浏览器工具走共用结果处理；短回执保留准确结果。
- [x] 文件/搜索的模型结果保留实际代码或匹配片段、路径和行号；网页结果保留 URL 与相关正文；写入/补丁摘要不重复大段输入。
- [x] 已采集内容在显示精简前进入快照，分页还原原次范围；文件改变或页面导航后仍读原次结果。
- [x] 明确区分投影省略与文件扫描/搜索停止等未采集范围，不为未捕获数据给出虚假详情引用。
- [x] 每条文本模型结果符合 8 KiB 预算；UTF-8 长单行、中文和 emoji 的分页不丢字、不重复。
- [x] 默认单行、错误短因和详情入口完整可用；截图图片的现有展示与模型传递不回退。
- [x] 真实工具循环断言请求体与详情还原；实跑受影响的文件/浏览器/改动相关 e2e，遵守现有审批和工作区边界。

## Comments

完成：实现并集成 `c165e5f`，已包含 03/04。正常 hooks 全通过 2352 passed / 1 skipped；进程环境 VITEST_MAX_WORKERS=1 避免既有真实 Git 用例资源超时，未改测试配置/超时。提交后 browser、acceptance、changes e2e 均 exit 0。网页捕获 174061 字节，实际模型回填 4343 字节，相比旧 30000 字符正文至少减少 91.5%，导航后原次分页准确恢复，截图链路不回退。覆盖长单行扫描达到 8 MiB 时保留已采集片段、中文错误证据、来源边界和 4000/8192 字节严格预算（先复现 4001>4000 后修复）。

01 衔接（`8692f22` / `5a8311f`）：共用入口 `tools/result-snapshot.ts`；工具声明 `resultSnapshot: true`，返回 `captured: { output, completeness: "complete" | "source-limited", sourceNote? }`，output 必须取显示截断之前的实际采集文本，旧 output 可保留兼容预览。主任务循环已有 `startToolResultCapture` / `captureToolResult`；`projectToolResult(output, info?, budget?)` 可扩展按类型证据。`previewToolArguments` 生成有效有界 JSON；补按对象/path/action 的稳定优先次序，避免大 content 键排在前面挤掉定位字段。详情 IPC 为 `tasks.toolResultDetails(taskId, hostCallId, offset?, field?)`，field 为 arguments/output；UTF-8 offset/nextOffset 分页，null 结束。共用 UI 默认收起且展开才读一页；新增定位 `tool-call-output-next`、`tool-call-arguments-next`、`data-page-offset`。01 的 process-segments 与 browser e2e 已通过。

完成后向 05 补充各工具完整性元数据和结果投影接入要点；如果摘要定位元素变化，标注受影响 e2e。

实施编排：集成分支 codex/tool-result-compact，起点 97dafe350c193ba6b106ccac985cbca4172251b0；按 Blocked by 推进，每票独立 worktree 与 TDD，验收完成后逐项勾选并置 done。
