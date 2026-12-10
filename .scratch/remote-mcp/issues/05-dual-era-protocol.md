# 05: 2026-07-28 协议接入与自动识别

**What to build:** 用户用同一服务器配置连接新旧协议服务，应用自动识别版本并成功发现能力、执行工具，不因传输同名而误判兼容。

**Blocked by:** 02 远程 HTTP 工具调用与静态 Headers

**Status:** done

## Acceptance criteria

- [x] 2026-07-28 服务可完成发现、能力展示及工具调用；请求元数据、HTTP 必需字段和结果形状符合该协议。
- [x] 自动识别服务端协议并选择互相支持的版本；识别使用无副作用请求，不重放用户工具来探测协议。
- [x] 保留现有 SDK 覆盖的旧版本初始化及 Streamable HTTP 路径；stdio 同样保留旧服务并覆盖新协议服务接入。
- [x] 未知或不支持版本给出可操作错误；新协议的明确错误不能误触发旧协议回退；不新增独立 HTTP+SSE transport。
- [x] 设置页能呈现协议/能力状态，主任务及子代理工具调用沿用相同执行审批和结果快照语义。
- [x] 新旧协议的额外能力可通过共同调用边界扩展，后续工单无需让业务入口自行猜测线协议。
- [x] 以新协议独占、旧协议独占、双协议和不兼容本地服务分别验证发现、调用、流断与有限重连；实跑相关 Electron E2E。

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

### 实施与验收（2026-12-10）

- 产品提交 `990bd8e`：独立现代 wire 与旧 SDK1.32.2 共用 era-aware adapter，HTTP/stdio 都先以 server/discover 安全识别；不会用工具做探测，也不把现代 Header 套在旧 Client 上。设置页显示实际版本/服务端能力，新增 manager.request 共同操作边界。
- `mcp-dual-era.test.ts` 30项真实本地线协议用例通过：现代独占/旧版独占/双协议/不兼容，JSON/SSE，强制 _meta/标准 Header 与 x-mcp-header 投射/安全编码、结果 discriminator/内容/结构化输出、默认2020-12、外部 $ref 拒绝、现代明确错误不回退、stdio 静默及迟到探测、工具结果未知不重放、只读列表最多一次重试和新操作惰性重连。旧版 HTTP/manager/task 回归亦通过。
- 桌面 service 新旧 HTTP 与 stdio 共存/加密凭据遮蔽/重启重连16项通过。正常提交钩子已跑过全仓 typecheck、lint、测试（core1040、desktop848、UI1010通过，两个既有 skip）及桌面/UI构建；追加双协议故障矩阵后针对性30项通过。
- 全仓 `pnpm build` 后真实 Electron：`test:e2e:mcp-http` 的 legacy JSON、legacy SSE、modern JSON、modern SSE 四种变体均通过（现代包含不支持版本的明确失败/无 initialize）；`test:e2e:mcp` 旧 stdio、`test:e2e:mcp-modern-stdio` 现代 stdio 都通过审批/工具/原次结果回看/重启。旧 stdio 长结果112583字节按页还原，未重跑工具。
- `test:e2e:subagents` 默认旧版与 `MCP_STDIO_ERA=modern` 两种变体均通过；现代子代理采用 ask，真实服务日志断言审批前0次、批准后1次，报告回流与重启回看通过。主任务/子代理继续走既有 ToolDefinition command 权限与快照链。
- `pnpm install --frozen-lockfile` 通过；新增 Ajv 引用复用基线8.20.0，锁文件仅增加3行。`check:e2e-locators` 与 `check:e2e-scripts` 通过。已合入集成基线 `348497d`（merge `49d1201`）。
- 首次全仓钩子只有既有 git-service 测试5秒超时；该38项单独重跑通过，随后正常钩子完整通过，未跳过检查。两次中间 E2E 被产物新鲜度保护拦下后重建并完成实跑，未计为通过。构建已有 zod注释/大块告警及10条既有 React refresh lint警告；退出码均成功。
- 后续接入事项已写入07/09/11/12/13/14 Comments及共享notes。05不实现/宣告 OAuth、资源/提示产品入口、订阅或表单/URL信息征询，也不新增sampling/Apps。公开 SaaS 工具调用验收归15，未据发现基线宣称已验收。

### 03 → 05 合并注意（2026-12-10）

- 03 为 `McpServerConfig` 新增宿主可选 cwd，工作区 stdio 必须在实际目录启动；manager stdio transport 仅新增 `cwd: config.cwd`。协议双栈装配请两支都保留 cwd。
- 03 的 `mcp-service.viewOf(config, selectedManager)` 供全局与各工作区 manager 共用；05 新增 state.protocol / view.protocol 后需在此转发。工作区 overview 也调用此函数，不另起无 owner 连接。

### 03 集成后的组合验收（2026-12-10）

- 合入最新集成 `588ff28`（含03）并解决调用适配器、viewOf、设置页和脚本索引冲突：统一 StdioClientTransport 继续使用宿主 cwd，现代探测和旧 SDK 握手共享此进程；全局及 scoped manager 的 viewOf 均转发 state.protocol，保留来源/信任/碰撞/覆盖逻辑。09/12/13 同时保留03与05交接。
- 重新冻结安装、桌面 MCP公开接口47项、协议30项、全仓 build、定位器/脚本检查通过。真实 Electron `test:e2e:mcp-workspace` 默认旧版与 `MCP_HTTP_ERA=modern MCP_STDIO_ERA=modern` 两种模式均通过；现代模式同时断言 scoped HTTP/stdio 卡片版本，并真实执行工作区相对脚本、主任务/子代理、信任前不启动、隔离、启停及四次启动恢复。
- 工作区新旧能力仍使用同一个时代适配边界，未额外创建无 owner 连接，也未重新实现03的工作区逻辑。后续票仍按对应工单边界接入。

- 合并提交 `b80408e` 的正常钩子完整通过：core1040、desktop854、UI1010项通过，两个既有 skip；typecheck、lint、定位器/脚本检查及最终桌面/UI构建均成功。组合后的现代 HTTP 审批/结果/重启与现代子代理 ask 审批也再次实跑通过。
