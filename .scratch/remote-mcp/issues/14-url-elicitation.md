# 14: URL 信息征询与外部流程续接

**What to build:** 服务器需要用户在外部页面完成敏感流程时，任务显示来源和目标链接，用户确认打开后按对应协议继续原操作。

**Blocked by:** 13 表单信息征询与任务归属

**Status:** ready-for-agent

## Acceptance criteria

- [ ] 新旧协议均支持 URL 信息征询，用户明确确认后才通过系统浏览器打开；显示来源服务器和可检查的目标地址。
- [ ] 外部流程的秘密不通过表单收集，不进入模型上下文或普通日志；不把服务器 Headers/应用凭据附加到浏览器目标。
- [ ] 支持接受/拒绝/取消，并按对应协议判断后续进展；不把打开浏览器本身当作外部流程已经成功。
- [ ] 沿用表单交互的任务/子代理归属、并发隔离、无归属拒绝和人工回答规则。
- [ ] 等待期间暂停对应操作执行超时，用户可取消；停止后取消关联等待，迟到通知或页面完成不得恢复执行。
- [ ] 重启保留交互记录而不自动续跑或重新打开页面；用户继续任务时按需重新请求。
- [ ] 用本地外部流程覆盖成功、失败、取消、并发、迟到完成及重启，并验证新旧协议续接差异；实跑相关 Electron E2E。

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
