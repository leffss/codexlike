# 05: 2026-07-28 协议接入与自动识别

**What to build:** 用户用同一服务器配置连接新旧协议服务，应用自动识别版本并成功发现能力、执行工具，不因传输同名而误判兼容。

**Blocked by:** 02 远程 HTTP 工具调用与静态 Headers

**Status:** ready-for-agent

## Acceptance criteria

- [ ] 2026-07-28 服务可完成发现、能力展示及工具调用；请求元数据、HTTP 必需字段和结果形状符合该协议。
- [ ] 自动识别服务端协议并选择互相支持的版本；识别使用无副作用请求，不重放用户工具来探测协议。
- [ ] 保留现有 SDK 覆盖的旧版本初始化及 Streamable HTTP 路径；stdio 同样保留旧服务并覆盖新协议服务接入。
- [ ] 未知或不支持版本给出可操作错误；新协议的明确错误不能误触发旧协议回退；不新增独立 HTTP+SSE transport。
- [ ] 设置页能呈现协议/能力状态，主任务及子代理工具调用沿用相同执行审批和结果快照语义。
- [ ] 新旧协议的额外能力可通过共同调用边界扩展，后续工单无需让业务入口自行猜测线协议。
- [ ] 以新协议独占、旧协议独占、双协议和不兼容本地服务分别验证发现、调用、流断与有限重连；实跑相关 Electron E2E。

## Context

以[已确认规格](../spec.md)为设计依据，接入事实和既有约束见[共享探索笔记](../notes.md)。前序票完成后的衔接注意事项记录在本票 Comments。

## Validation

涉及的逻辑运行针对性自动测试；任何界面交互变更均先全仓 pnpm build，再实跑相关 Electron E2E。检查命令直接取退出码，不接吞退出码的管道。

## Comments

### 02 → 05 衔接（2026-12-10）

- `mcp/legacy-http.ts` 收口 SDK 1.32.2 StreamableHTTPClientTransport 创建；manager 暂仍直接使用旧 SDK Client 初始化/列工具/调用。05 应在此与 stdio 建立真正的双协议调用边界，不能把这次 transport 接入当作现代兼容；不兼容版本与独立 HTTP+SSE 已明确失败。
- HTTP fetch 只向精确配置 endpoint 注入静态 Headers，并强制 manual redirects；所有重定向均拒绝，同源 `/auth` 也不发送。未使用 `requestInit.headers`，不得改回该路径，因 SDK 会将其合并到 OAuth metadata/token/registration；认证网络需要独立路径。共用纯 URL/Header 验证为 `validateMcpHttpConfig`。
- `manager` 的 tools/list 仅针对网络 TypeError/SDK connection closed/timeout 有一次有限重试，工具没有自动重放。HTTP 工具已进入 SDK 调用后遭遇传输/超时等非确定响应时，返回“结果未知”并要求核对远端；05 的版本探测与后续协议续接必须保留此边界，不可借真实 tools/call 探测协议。
- 本地夹具 `tests/mcp/fixtures/http-mcp-server.mjs` 由 client 测试与 Electron 共用，支持 JSON/SSE、匿名或静态凭据、断线/版本拒绝/重定向；可扩展现代模式。HTTP E2E JSON 与 `MCP_HTTP_SSE=1` 两次都覆盖审批、重启和原次结果回看，既有 stdio mcp.mjs 保持通过。

### 03 → 05 合并注意（2026-12-10）

- 03 为 `McpServerConfig` 新增宿主可选 cwd，工作区 stdio 必须在实际目录启动；manager stdio transport 仅新增 `cwd: config.cwd`。协议双栈装配请两支都保留 cwd。
- 03 的 `mcp-service.viewOf(config, selectedManager)` 供全局与各工作区 manager 共用；05 新增 state.protocol / view.protocol 后需在此转发。工作区 overview 也调用此函数，不另起无 owner 连接。
