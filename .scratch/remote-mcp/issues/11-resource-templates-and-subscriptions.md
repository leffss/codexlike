# 11: 资源模板、参数补全与订阅更新

**What to build:** 用户可通过资源模板填写参数、使用服务端补全并读取资源；订阅到内容变化时收到提示，由用户决定是否替换任务中的旧版本。

**Blocked by:** 09 MCP 资源浏览、附加与 agent 读取

**Status:** done

## Acceptance criteria

- [x] 新旧协议按服务端声明展示分页资源模板，填写参数并解析为资源读取；未声明能力时不发送不支持请求。
- [x] 参数补全支持取消和快速输入，迟到补全不能覆盖当前输入，也不跨任务/服务器串用。
- [x] 按对应协议订阅支持的资源及列表变更；设置中可关闭能力，离开使用范围或停止后收回不再需要的订阅。
- [x] 内容变化只显示有新版本，不自动更改已附加内容或发起模型请求；用户替换后新旧快照仍可区分。
- [x] 有限重连后按需恢复活动订阅，不因重启自动改写历史任务；模板、订阅和缓存保持工作区及账号边界。
- [x] 覆盖分页、补全竞争、资源更新、列表变化、取消、断线及不支持订阅的服务；实跑相关 Electron E2E。

## Context

以[已确认规格](../spec.md)为设计依据，接入事实和既有约束见[共享探索笔记](../notes.md)。前序票完成后的衔接注意事项记录在本票 Comments。

## Validation

涉及的逻辑运行针对性自动测试；任何界面交互变更均先全仓 pnpm build，再实跑相关 Electron E2E。检查命令直接取退出码，不接吞退出码的管道。

## Comments

### 05 → 11 衔接（2026-12-10）

- 共同方法边界是 manager.request；订阅需要在 `mcp/connection.ts` 增加独立 listen/通知接口。当前现代 HTTP SSE reader 只等待本次 JSON-RPC 结果、之后关闭流，stdio 路由普通响应；都不能直接当 subscriptions/listen 消费器。
- 现代订阅必须验证首条 acknowledged 并按 _meta subscriptionId 路由，取消/重连按 listen 生命周期；旧资源订阅和通知继续在内部 SDK Client 装配，不要将 GET 或 resources/subscribe 伪装成现代订阅。05 不宣告客户端订阅、sampling、roots 或 Apps 支持。
- 服务能力原样位于 state.protocol.capabilities，ttlMs/cacheScope 保留在现代 discovery；不跨配置/账号保存发现数据。资源快照更新策略仍属于11。

### 09 → 11 衔接（2026-12-11）

- `McpService.listResources(serverId, actualWorkspacePath, cursor?, McpOperationOptions?)` 返回 `{resources,nextCursor?}`，不自动展开所有页；用户选择器与 agent `list_mcp_resources` 共用此边界。资源模板/补全应在 `mcp-resources.ts` 同一来源门禁中扩展，复用 `manager.request` 的 era-aware API，不自行拼协议 Header/_meta。
- `McpResourceInfo` 的 URI 是独立远端身份，不是文件路径。工作区 ID 与全局 ID 不共享；资源能力偏好以 `mcp-resources:<serverId>` 加 canonical 工作区前缀持久保存。现有资源开关同时约束列表、读取、附加和旧工具定义的执行，不得让模板读取成为绕过入口。
- 资源查询只对 `isMcpReadTransportError`（agent-core/node 出口）最多恢复一次；远端拒绝、无效内容与取消不重试。agent 请求从 ToolExecutionContext 转发 task/executor/toolCall owner、signal，用户浏览使用独立可取消请求；13 将管理同一逻辑操作的交互及活动执行时间。
- 已附加快照不可修改。订阅仅提示新版本，用户确认替换应重新 attach 生成新 ref；`resourceSnapshot(ref,path)` 是纯本地读取，重启/展开不触发远端读取。固定输入的模型投影与原次分页复用 `read_tool_result`，不能以更新后的 URI 再读来补原文。
- 已知凭据在名称、正文进入 IPC/快照前遮蔽；含凭据的 URI 与分页游标排除或拒绝，不重写这些远端身份。模板 URI、补全值和订阅元数据需要同样审查。

### 11 实施记录与验收证据（2026-12-11）

- 已重读仓库外协议／工作区探索笔记与官方 2026-07-28、2025-11-25 Resources、Completion 和现代 Subscriptions 一手文档；模板仍使用 `resources/templates/list`，补全使用 `completion/complete` 的 `ref/resource` 或 `ref/prompt`，未把旧版订阅 API 当作现代协议。
- `McpManager.listen` / `McpConnection.listen` 是共同监听接缝。现代 HTTP POST SSE 与 stdio 都验证首条 acknowledged、accepted subset 和 subscriptionId；旧版在 SDK Client 注册 resource/list_changed 与 resource/updated notification handler，按 URI 共享订阅引用计数。初始握手超时与可取消监听生命周期分离，监听不占用工具执行预算。
- 模板、补全与订阅从 `mcp-resources.ts` 复用09范围、能力、凭据、预算及快照边界。模板／URI／游标与补全候选含已知凭据时排除或拒绝，不改写远端身份；订阅只向 IPC 发送允许的 URI 与事件类型，不转发远端 metadata。
- 用户在输入区填写 URI 模板参数、获得可取消补全并附加；附加快照及已发送历史资源有更新时显示提示。用户明确读取新版本才创建新 ref，附加到下次输入；原快照与已发送消息不变，通知、重启与历史展开均不调用模型或远端 read。
- 已完成针对性验证：HTTP公开manager21项、dual-era34项（含并发stdio ID分流）、resources公开service22项，加06 live-resource2项、browser stub24项；新／旧 Electron `mcp-resource-templates.mjs` 均实跑，覆盖初始输入区、分页、补全竞争、模板读取取消、不支持订阅的来源、内容／列表更新、显式替换、历史下一次附加、断线恢复、固定版本重启与关闭订阅。全仓 build 在 Electron 场景前完成。
- 已合并06／07至集成 `d1f93d1`：监听持有 logical lease，捕获 manager.generation 与 mcpConfigIdentity；同一JSON对象键重排不误取消，真正的配置／信任／秘密／账号代次变化会收回监听。原次只读操作可完成，但重试不迁移来源；迟到补全在返回IPC前再次核对代次并丢弃。
- 最终全仓 build 后，新／旧 `mcp-resource-templates.mjs` 与新／旧09 `mcp-resources.mjs` 共四条实际 Electron 场景通过；稳定已批准服务器在新增未批准兄弟声明时仍可浏览模板。正常提交钩子承担全仓 lint/typecheck/test 与最终打包，结果以本次提交退出码为准。
- 测试只使用本地可重复服务；真实SaaS及额外二进制／Prompts／URL Elicitation组合验收仍由10／12／14／15完成，未把本地fixture当真实服务验证。

### 完整检查复核（2026-12-12）

首次正常提交钩子在 agent-core 全测得到1106 passed、1 skipped，仅既有 `subagents.test.ts:3622` 并发顺序断言失败：两条UUID集合相同、数组顺序相反。持久化实际按 `created_at,rowid` 排序，createdAt取工具开始时刻；result事件按并发工具完成顺序到达，两者没有相同顺序保证。未改实现、断言或timeout，原样隔离复验该用例1 passed；随后重跑唯一正常提交钩子，最终提交以其完整退出结果为准。

第二轮正常钩子 core1107 passed／1 skipped、desktop900 passed／1 skipped；UI暴露空资源初始输入区仍无条件调用overview的生命周期错误（3文件54例同一原因）。修正为picker未打开且无附加／历史资源时不启动发现或监听，不改测试mock或断言；先复验受影响UI文件，再跑正常钩子。

修正后受影响UI三文件57例全部通过；按新watch gate代码重新全仓 `pnpm build` 后，modern／legacy templates两条实际Electron场景均退出0，覆盖初始空输入区、主动打开、附加与订阅及历史更新。

最终正常提交钩子完整退出0（feature commit `c12105e`）：ADR、E2E定位器／脚本、全仓lint／format／typecheck通过；agent-core78文件1107 passed／1 skipped，desktop99文件900 passed／1 skipped，UI85文件1010 passed；随后desktop与UI build通过。既有Fast Refresh及bundle体积warning未变，未跳过钩子、未改断言或timeout。工作区以最终提交后git status核验。
