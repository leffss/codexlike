# 09: MCP 资源浏览、附加与 agent 读取

**What to build:** 用户从任务输入区选择文本资源附加，agent 也可按权限发现和读取资源；任务保留读取当时的内容供模型使用及用户回看。

**Blocked by:** 03 工作区 MCP 配置发现、信任与隔离；05 2026-07-28 协议接入与自动识别

**Status:** ready-for-agent

## Acceptance criteria

- [ ] 新旧协议按服务器能力提供分页资源列表，显示服务器及配置来源；用户能选择并附加资源到当前任务。
- [ ] agent 可按需发现与读取资源，不自动把所有资源注入上下文；主任务和子代理仅访问所属范围内可用服务器。
- [ ] agent 读取沿用读取类操作权限，MCP 工具仍遵守执行审批；设置页提供相应能力开关，禁用后不可绕过。
- [ ] 附加及读取内容遵循上下文预算、截取及原次内容回看机制，返回错误保留明确原因；查看快照不重新读取远端。
- [ ] 同 URI 在不同服务器/工作区不混淆；已附加内容固定当时版本，重启后回看不悄悄拉取新版本。
- [ ] 分页和读取可有限重试；取消或停止后不将迟到内容注入已停止任务。
- [ ] 以新旧协议服务验证用户附加、agent 读取、权限、隔离、长内容及重启回看，实跑相关 Electron E2E。

## Context

以[已确认规格](../spec.md)为设计依据，接入事实和既有约束见[共享探索笔记](../notes.md)。前序票完成后的衔接注意事项记录在本票 Comments。

## Validation

涉及的逻辑运行针对性自动测试；任何界面交互变更均先全仓 pnpm build，再实跑相关 Electron E2E。检查命令直接取退出码，不接吞退出码的管道。

## Comments

### 05 → 09 衔接（2026-12-10）

- `McpManager.request(serverId, method, params, McpOperationOptions)` 是共同调用边界；已连接的现代/旧版 HTTP 以及 stdio 都走 `mcp/connection.ts`，业务入口不要创建 SDK Client 或自行添加 `_meta`/协议 Header。`states().protocol` 提供 era、实际协议版本和原始服务端 capabilities。无 tools 能力的资源/提示服务也可成功连接，不会发送 tools/list。
- 该方法原样保留 complete/input_required 的 resultType；旧版缺省被正规化为 complete，现代缺省或未知值拒绝。09 负责资源领域的结果校验/预算/快照与读取类审批；不能把 input_required 当作资源成功，13 将在适配器中接入 MRTR。
- 通用 request 不重试任何操作。现有连接发现 tools/list 只对传输故障最多重试一次；09 可为只读资源查询增加明确有界恢复，不能扩大为工具重放。HTTP 请求默认精确 endpoint + manual redirect；8 MiB 响应上限，取消以 AbortSignal 传播。
- `mcp-dual-era.test.ts` 使用真实本地服务检验资源/提示的共同调用形状及现代 Mcp-Name UTF-8 Header 编码；没有实现09 的资源产品入口。

### 03 → 09 衔接（2026-12-10）

- 能力归属必须使用实际 `record.workspacePath` / 子代理 `port.workspacePath`；bootstrap 的任务工具工厂现传上下文，`mcp-service.taskTools(builtin,path)` 解析全局与该目录的有效覆盖。不要从渲染器当前选择或 workspaceOriginPath 推断资源 owner。
- service 持有全局 manager + 规范路径的工作区 manager；新增资源 API 应复用同一有效来源/信任门禁，不创建绕过信任的连接。工作区 config.id 是路径+声明名摘要，全局 ID 是独立 UUID；资源 URI 单独不足以标识来源。
- 设置 `overview(path)` 返回 source/overridden 与遮蔽 workspace snapshot；无效/未信任覆盖不回退全局。实际调用/附加必须再次以宿主 owner 验证，不信任 renderer 回传的 source。

### 13 → 09 衔接（2026-12-11）

- 资源工具 `op(context)` 请转发 `elicit: context.requestMcpElicitation`；taskId/executorId/toolCallId 均取运行 context，manager.request 覆盖权威 generation（不沿用占位0）。没有运行 task/operation 的 UI 预览不弹表单并 decline，不能从当前查看任务推断来源。完整逻辑请求持有同一连接，MRTR续接在 adapter 内完成。
- manager 新增 `redact(text)` 宿主注入点；service 已把04当前/历史范围凭据 redactor 传给全局和工作区 managers。表单 message/title/description 遮蔽，敏感字段标识/enum/default 拒绝；host ID保持原样。不要将私有凭据列表传到 renderer。
