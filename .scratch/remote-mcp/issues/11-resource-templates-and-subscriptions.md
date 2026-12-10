# 11: 资源模板、参数补全与订阅更新

**What to build:** 用户可通过资源模板填写参数、使用服务端补全并读取资源；订阅到内容变化时收到提示，由用户决定是否替换任务中的旧版本。

**Blocked by:** 09 MCP 资源浏览、附加与 agent 读取

**Status:** ready-for-agent

## Acceptance criteria

- [ ] 新旧协议按服务端声明展示分页资源模板，填写参数并解析为资源读取；未声明能力时不发送不支持请求。
- [ ] 参数补全支持取消和快速输入，迟到补全不能覆盖当前输入，也不跨任务/服务器串用。
- [ ] 按对应协议订阅支持的资源及列表变更；设置中可关闭能力，离开使用范围或停止后收回不再需要的订阅。
- [ ] 内容变化只显示有新版本，不自动更改已附加内容或发起模型请求；用户替换后新旧快照仍可区分。
- [ ] 有限重连后按需恢复活动订阅，不因重启自动改写历史任务；模板、订阅和缓存保持工作区及账号边界。
- [ ] 覆盖分页、补全竞争、资源更新、列表变化、取消、断线及不支持订阅的服务；实跑相关 Electron E2E。

## Context

以[已确认规格](../spec.md)为设计依据，接入事实和既有约束见[共享探索笔记](../notes.md)。前序票完成后的衔接注意事项记录在本票 Comments。

## Validation

涉及的逻辑运行针对性自动测试；任何界面交互变更均先全仓 pnpm build，再实跑相关 Electron E2E。检查命令直接取退出码，不接吞退出码的管道。

## Comments

### 05 → 11 衔接（2026-12-10）

- 共同方法边界是 manager.request；订阅需要在 `mcp/connection.ts` 增加独立 listen/通知接口。当前现代 HTTP SSE reader 只等待本次 JSON-RPC 结果、之后关闭流，stdio 路由普通响应；都不能直接当 subscriptions/listen 消费器。
- 现代订阅必须验证首条 acknowledged 并按 _meta subscriptionId 路由，取消/重连按 listen 生命周期；旧资源订阅和通知继续在内部 SDK Client 装配，不要将 GET 或 resources/subscribe 伪装成现代订阅。05 不宣告客户端订阅、sampling、roots 或 Apps 支持。
- 服务能力原样位于 state.protocol.capabilities，ttlMs/cacheScope 保留在现代 discovery；不跨配置/账号保存发现数据。资源快照更新策略仍属于11。
