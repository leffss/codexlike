# 13: 表单信息征询与任务归属

**What to build:** 服务器在任务操作中请求普通补充信息时，用户在任务中填写表单并接受、拒绝或取消，操作按相应协议继续。

**Blocked by:** 03 工作区 MCP 配置发现、信任与隔离；05 2026-07-28 协议接入与自动识别

**Status:** ready-for-agent

## Acceptance criteria

- [ ] 新旧协议均可处理表单信息征询；字段渲染和校验覆盖所声明支持的 schema，不支持的 schema 明确返回错误而非假接受。
- [ ] 显示来源服务器及主任务/子代理身份，按发起操作关联交互；无法可靠归属的请求不弹交互并明确拒绝。
- [ ] 并发请求逐项呈现并独立回答，不能把某个任务/子代理的答案交给另一操作。
- [ ] 模型及任务自动批准不能代答；表单仅用于普通信息，敏感凭据不经表单或模型上下文收集。
- [ ] 接受/拒绝/取消均映射到对应协议语义；新协议输入续接和旧协议反向请求分别处理，不能作为普通断线重试。
- [ ] 等待用户时暂停对应操作执行超时，任务或子代理停止后关闭交互，迟到回答不恢复执行。
- [ ] 重启保留交互记录但不自动续跑调用，用户继续时重新发起必要交互。
- [ ] 以新旧协议服务覆盖各答复、校验、并发、无归属、停止和重启；实跑相关 Electron E2E。

## Context

以[已确认规格](../spec.md)为设计依据，接入事实和既有约束见[共享探索笔记](../notes.md)。前序票完成后的衔接注意事项记录在本票 Comments。

## Validation

涉及的逻辑运行针对性自动测试；任何界面交互变更均先全仓 pnpm build，再实跑相关 Electron E2E。检查命令直接取退出码，不接吞退出码的管道。

## Comments

### 05 → 13 衔接（2026-12-10）

- 双版本判断与线协议集中于 `mcp/connection.ts::openMcpConnection`；现代使用独立 wire，旧版保留 SDK1.32.2 Client。`McpManager.request` 提供共同方法边界，`McpOperationOptions.owner` 已传入 taskId/subagentId/operationId/config generation；serverId 与范围由宿主 scoped manager 确定。请在适配器内增加交互协调，而非让任务/设置入口分支旧 Client/现代 wire。
- 目前两种协议均只声明空 clientCapabilities；没有表单协调器，绝不提前宣告 elicitation。现代 input_required 保留原字段返回，工具适配器明确报告尚未启用并停止，没有自动续接。13 需在此接管校验 inputRequests、回显/清除 opaque requestState、inputResponses 及有界续接，完成后才宣告支持。
- 旧 Client 在适配器内部创建；13 在内部安装 SDK handler，无法证明发起操作归属时明确拒绝，不能用入站 requestId 猜发起 toolCallId。stdio 探测使用负数 ID，旧 SDK 从非负数分配 ID；已实测迟到探测响应不碰撞旧 tools/list。不得取消这条隔离。
- 当前 wire 时钟仅覆盖实际远端请求；13 需应用层 active-time 管理并在等待用户时停钟。SDK 没有公开 pause/resume timeout；取消要关闭交互并阻止迟到回答，重启不可自动重放。
- 网络故障工具结果未知与协议续接分开；03 的工作区/服务器稳定身份与 task/executor/toolCallId 仍须由宿主传入，不能从模型参数或现代 requestState 推导。

### 03 → 13 衔接（2026-12-10）

- 实际执行 owner 已沿任务工具工厂贯通：主任务用 record.workspacePath，子代理用 port.workspacePath；执行 context 原有 taskId/executorId/toolCallId 必须继续传给协议操作，不以当前设置预览目录归属交互。
- 工作区 manager 与全局 manager 独立；config.id 绑定规范路径+声明名，工作区覆盖不继承全局连接/账号。新增 Elicitation 宿主 API 应携带服务器 owner + 操作 owner，未信任来源不能触发连接/登录/交互。
- 03 没有通用协议 request/operation owner 接口；05 将提供 request(serverId,method,params,McpOperationOptions)，按其交接接入，不将 UI 选择当作请求来源证明。
