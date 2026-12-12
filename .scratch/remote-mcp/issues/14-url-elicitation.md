# 14: URL 信息征询与外部流程续接

**What to build:** 服务器需要用户在外部页面完成敏感流程时，任务显示来源和目标链接，用户确认打开后按对应协议继续原操作。

**Blocked by:** 13 表单信息征询与任务归属

**Status:** done

## Acceptance criteria

- [x] 新旧协议均支持 URL 信息征询，用户明确确认后才通过系统浏览器打开；显示来源服务器和可检查的目标地址。
- [x] 外部流程的秘密不通过表单收集，不进入模型上下文或普通日志；不把服务器 Headers/应用凭据附加到浏览器目标。
- [x] 支持接受/拒绝/取消，并按对应协议判断后续进展；不把打开浏览器本身当作外部流程已经成功。
- [x] 沿用表单交互的任务/子代理归属、并发隔离、无归属拒绝和人工回答规则。
- [x] 等待期间暂停对应操作执行超时，用户可取消；停止后取消关联等待，迟到通知或页面完成不得恢复执行。
- [x] 重启保留交互记录而不自动续跑或重新打开页面；用户继续任务时按需重新请求。
- [x] 用本地外部流程覆盖成功、失败、取消、并发、迟到完成及重启，并验证新旧协议续接差异；实跑相关 Electron E2E。

## Context

以[已确认规格](../spec.md)为设计依据，接入事实和既有约束见[共享探索笔记](../notes.md)。前序票完成后的衔接注意事项记录在本票 Comments。

## Validation

涉及的逻辑运行针对性自动测试；任何界面交互变更均先全仓 pnpm build，再实跑相关 Electron E2E。检查命令直接取退出码，不接吞退出码的管道。

## Comments

### 05 → 14 衔接（2026-12-10）

- 先复用13 的 adapter 协调器；现代 InputRequiredResult 与旧 SDK 反向请求是不同路径。05 不宣告 URL elicitation，也不会因工具的协议错误或传输不确定性自动重放。
- 现代错误识别只把 -32020/-32021/-32022 作为发现阶段的现代证据；旧 -32042 不能当现代续接信号。旧 elicitationId/complete 通知须留在 legacy adapter 内，不能套进现代 requestState。

### 13 → 14 衔接（2026-12-11）

- 适配器 `mcp/connection.ts::elicitForm` 是输入模式分派扩展点：现代 MRTR inputRequests 和旧 ElicitRequestSchema handler 都到这里。14 增 URL 分派与自身 host input/response union，复用 owner、安全无 owner decline、budget.pause、signal 与同一逻辑操作寿命；不要用旧入站 requestId 推断 toolCallId。
- legacy 共享发现连接一律 decline；有可靠 host owner + elicit 回调的 tools/call、resources/read、prompts/get 使用独立初始化的单操作通道，发出操作前的反向请求仍 decline。通道成本为每个操作额外进程/HTTP会话，禁止退回“当前任务”猜归属；不能维持此边界的服务应明确失败。
- UI `InteractionPanel` 新增 kind=mcp-form，`McpElicitationForm` accept/decline/cancel，来源含 serverName 与主/子代理，operationId 可查看；`InteractionHistory` 只读，重启走既有 pending→cancelled，不恢复 waiter。表单不在任务自动批准范围、不追加模型问答快照。URL 另扩 union/响应校验/历史，不能把 URL 接受当已完成。
- testid: mcp-elicitation-form、mcp-field-<name>、mcp-elicitation-{accept,decline,cancel}、mcp-elicitation-error；原 interaction-source/count/composer-stop 不变。

### 14 实施与验证记录（2026-12-12）

- 核对主规范 [2026-07-28 URL Elicitation](https://modelcontextprotocol.io/specification/2026-07-28/client/elicitation) 与 [2025-11-25 URL Elicitation](https://modelcontextprotocol.io/specification/2025-11-25/client/elicitation)：现代仅使用原方法/参数、opaque requestState、当前 inputResponses；旧版 elicitationId/complete 与 -32042 留在 legacy 单操作通道。打开页面只表示人工同意，最终结果由服务器决定；普通网络不确定性仍不重放工具。
- 复用13的 requestMcpElicitation、owner/manager lease、活动时间预算及交互持久化；新增 mcp-url union，主任务两个分支与子代理均按实际来源呈现。无法归属、初始化/发现阶段反向请求明确 decline；任务自动批准不回答 URL。接受/拒绝/取消与并发等待均独立，停止取消 waiter、网络及旧通道，重启只保留记录。
- 完整 URL 只保存在当前逻辑操作的内存 Map。任务 UI/持久历史只接收安全 origin、已脱敏说明与状态；私有 path/query/fragment 及其 nonce 不送入模型。先“检查完整地址”在宿主原生 dialog 瞬时展示，不导航；返回后另一次明确确认才由 shell.openExternal 打开原始目标。协议层也拒绝绕过检查的一次答复直接导航。系统打开器不附加 MCP Headers/应用凭据；拒绝非 HTTPS（回环开发 HTTP 除外）、userinfo 及非网页 scheme。
- 相同 owner 再次收到相同 URL 时呈现“已完成，继续检查”，不重复开页。现代按有界 MRTR 让服务器判断状态；legacy 仅已注册 ID 的 complete 可结束外部等待，未知/重复 ID 忽略。-32042 明确所需 URL 完成后，通知或人工继续才允许该旧版协议原请求续接；没有普通工具重放。legacy 页面等待也暂停活动预算，native 打开失败会终止对应 owner，不能由 peer 的成功结果掩盖。
- 对完成结果、远端错误和业务 JSON 键统一遮蔽当前 URL/nonce，保留 MCP result/content/role 等协议结构与枚举；不改 wire 身份或 opaque state。公开 client RED→GREEN 覆盖双 era URL 支持、完整目标检查与独立同意、原始错误回显、与协议词重合的私有路径、native 失败不能假成功。普通 form 的敏感字段拒绝继续由13负责。
- 授权的测试夹具修复：tests/safe-listener.mjs（含小 .d.mts）共享原 browser safe-port.ts 的完整 WHATWG bad-port set；HTTP/OAuth/URL 夹具和 PKCE 内联服务复用，browser 旧 import 路径转发。确定性 OS listen/address spy 先 RED 复现旧 >10080 策略误拒7777，再 GREEN 验证7777一次分配、10080才重分配；既有10080 public-client recovery 保留。没有改生产连接、回退、SDK、超时或断言宽度。
- 已合入最新 integration51b96b6（08+12），保留 prompts/completions 与 form/url capability 并存，以及 prompt kind 不进入 resource watch。最终针对性 core 六文件135例、desktop URL/OAuth/prompts 三文件21例、core typecheck 均退出0；随后全仓 pnpm build15603退出0。
- 最新集成上 node packages/desktop/e2e/mcp-url-elicitation.mjs（99926）modern/legacy 都退出0：主任务、两独立任务、双子代理并发、强制检查再确认、拒绝/取消、停止、强杀重启、origin-only历史/普通持久文件及模型隐私、重启不调用/不再打开页面。此前首次modern场景在双子代理步骤直接点击未检查的禁用按钮失败；改为逐项检查完整地址后的独立确认，最终完整双era已实跑通过。
- 实际 Windows 系统浏览器：MCP_URL_REAL_BROWSER=1 node packages/desktop/e2e/mcp-url-elicitation.mjs（57689）modern/legacy均退出0。此模式清空local opener adapter，实际走 shell.openExternal；本地外部夹具必须观察 Chrome/Edge/Firefox browser UA 才完成，node fetch不能冒充。无需个人账号或人工登录。常规 Electron 场景的local adapter只记录安全origin，不冒称native证明。
- 最新集成上原form Electron双era72908与OAuth双era50750均退出0，覆盖原表单校验/自动批准边界、OAuth刷新轮换、强杀凭据恢复、不重放与退出。新增modern混合场景 node packages/desktop/e2e/mcp-mixed-elicitation.mjs 退出0：同一操作先人工同意401重授权，再回答普通form并检查/打开URL，精确续接同一state和两份inputResponses；外部请求无MCP bearer/X-Private，模型与持久历史无一次性nonce。
- 关闭观察：该混合场景业务断言通过后，finally/closeApp期间出现 git:status 的 statement has been finalized / ERR_INVALID_STATE；没有把此日志当成已排除的问题，完整复现入口及上下文已交15继续判断退出资源回收。

- 合流后的补充真实检查：HTTP外部服务在owner停止后继续存在，随后页面实际完成及迟到accept不增加tools/call；structuredContent业务JSON键中的原target/nonce也在公开request边界遮蔽。新OAuth+URL/URL窄子集3821共30例退出0。最终prompts Electron37211 legacy/modern均退出0，确认提示能力与form/url并存。
- 所有票面AC已完成。功能提交 `718cb5ac787b3b25acd60dadee3636d61d50439c` 经正常 pre-commit96771 完整退出0：ADR、E2E locator/scripts、lint（0 errors / 10既有warnings）、lint-staged、全仓typecheck、core1166 passed +1既有skip、desktop919 passed +1既有skip、UI1010 passed，以及最终desktop/UI构建均通过；没有hook bypass。
