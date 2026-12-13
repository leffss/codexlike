# MCP 接入探索事实

以下为本次设计访谈时的代码基线，不是目标实现。定位使用符号及搜索提示，避免依赖易漂移的行号。

- `packages/agent-core/src/mcp/types.ts`：`McpServerConfig` 只有 command/args/env；`manager.ts` 只构建 `StdioClientTransport`。检索 `rg -n 'McpServerConfig|StdioClientTransport' packages/agent-core/src/mcp`。
- `packages/desktop/src/mcp/mcp-store.ts`：`createMcpStore` 固定保存 `mcp-servers.json`，环境变量逐值加密；`bootstrap.ts` 从全局数据目录装配，未读取 `.mcp.json`。
- `bootstrap.ts` 的 `taskTools` 工厂与 `mcp-service.ts` 的 `taskTools` 不按工作区过滤，主任务／子代理共享全局 MCP 工具。
- 工具名由服务器展示名归一化产生，禁用集合以工具全名保存；增加工作区边界时须同步检查工具标识、冲突及开关归属。
- 当前 `McpServerView.config` 可返回解密配置给渲染进程，错误保留 SDK 原因及 stdio stderr；新增凭据应一并收紧回传和脱敏边界。
- 当前设置界面支持添加、删除、重连及工具启停，缺少编辑入口。
- 断线保留已知工具，下次调用惰性重连，工具调用本身没有自动重试。
- 本地实际 SDK 为 `@modelcontextprotocol/sdk` 1.32.2，`dist/esm/types.js` 的支持列表最高 2025-11-25。它已有 HTTP、OAuth 原语、Resources、Prompts 和旧协议 form/url Elicitation API，但应用尚未装配这些能力。
- 2026-07-28 改用每请求元数据、`server/discover`、`subscriptions/listen` 和 `InputRequiredResult/inputResponses`；不能只接入旧 SDK transport 即满足双协议目标。

## 相关约束

- ADR 0027：Windows 凭据持久化使用 CurrentUser DPAPI，禁止失败时明文回退。
- ADR 0046：MCP 重连阶段是现有启动就绪屏障的一部分；新增交互登录不得无限阻塞此阶段。
- 当前阶段只完成设计文档，未改产品代码、未执行实现验收。工作区原有 `docs/research/new-features-benchmark.md` 非本次修改。

## 实施约定（2026-12-09）

- 集成分支：`codex/remote-mcp-integration`；实现基线：`b3adb660fb66fc35ba528881ca9ad2cb22d8f856`。
- 用户已确认全部工单的 TDD 测试边界：MCP store/service 公开接口（保存、遮蔽、范围隔离与恢复）；MCP client 对本地协议／OAuth 测试服务（新旧协议、认证及交互续接）；Electron 用户操作（设置、任务及子代理完整流程）。前两类不替代界面验收，Electron 场景不穷举协议细节。
- 真实 SaaS 验收由实现方选择公开可匿名访问的服务，不使用个人账号、不注册或付费；真实服务缺少的能力仍须明确记录。
- 本次实现的协议／SDK 探索已保存在仓库外共享文件 `C:/Users/leffss/.codex/remote-mcp-protocol-notes.md`；后续 02、05、07、08、11、13、14、15 实现者先读此文件，再核对所用依赖。尤其注意 SDK 的 `requestInit.headers` 会并入 OAuth 请求，现代 Header 投射不可省略，旧协议入站请求 ID 不等于发起操作 ID。
- 工作区、主任务／子代理、输入区、快照及交互生命周期接入点见仓库外 `C:/Users/leffss/.codex/remote-mcp-workspace-notes.md`，供 03、06、09、12、13 复用；当前工具工厂只在消息开始解析一次，06 需要覆盖消息内后续模型请求，不能仅修改现有零参数工厂的返回值。

## 一手协议参考

- 2026-12-10 的匿名端点发现实测见 [真实服务基线](./real-service-baseline.md)；它不替代工单 15 的最终应用接入验收。

- [版本与兼容](https://modelcontextprotocol.io/specification/2026-07-28/basic/versioning)
- [2026-07-28 变更](https://modelcontextprotocol.io/specification/2026-07-28/changelog)
- [旧协议 Elicitation](https://modelcontextprotocol.io/specification/2025-11-25/client/elicitation)
- [新协议 Elicitation](https://modelcontextprotocol.io/specification/2026-07-28/client/elicitation)

## 05 实施接缝（2026-12-10）

- `agent-core/src/mcp/connection.ts` 拥有现代/旧版自动识别与共同 request 边界。现代先发无副作用 server/discover；HTTP 仅400且无可识别现代错误才回退，stdio 非现代错误或1.5秒探测超时可回退。HTTP 探测遵从配置的连接超时；网络故障、401/403、现代 -32020/-32021/-32022 不误回退。
- 现代支持版本2026-07-28；旧版支持列表由安装的 SDK1.32.2 验证（最高2025-11-25）。不存在互相支持的现代版本时明确失败，不偷偷以现代 Header 驱动旧 SDK。现代 stdio 也不执行 initialize。
- 现代工具 schema 默认 JSON Schema2020-12，同时支持显式 draft-07。验证器使用仓库已有版本 Ajv8.20.0，无网络 $ref resolver；schema256KiB、遍历4096项、嵌套32层、组合关键字32处上限。无效 schema/HTTP Header 注解工具被排除，其余合法工具继续可用。现代结构化输出支持任意 JSON 值，纯结构化结果按 JSON 文本保留给既有快照链。
- HTTP 每次请求携带必需协议 Header 与 _meta，tools/call 的嵌套 primitive x-mcp-header 按静态 properties 路径投射；Mcp-Name/Mcp-Param 均支持规范 UTF-8 Base64 sentinel。配置 Headers 仍只发送给精确 endpoint，不跟随重定向。JSON/SSE 响应8MiB 上限，所有普通请求有超时和 AbortSignal。
- 工具传输不确定性不自动重放；本地未发送的参数拒绝、收到的现代远端协议错误与本地连接/超时错误可区分。tools/list 只对可识别传输错误最多重试一次。McpRemoteError 保留 code/data 供未来协议协调器使用。
- `McpServerState.protocol` 与桌面 view.protocol 保留协议版本、era、服务端能力及现代 cache hints；设置页 data-testid=mcp-protocol 呈现版本与服务端声明。仅空客户端能力被宣告；资源/提示产品入口、订阅、OAuth 和信息征询分别归后续票，不能从服务端 capabilities 推断客户端已经支持。
- 依据已重读的官方 [发现](https://modelcontextprotocol.io/specification/2026-07-28/server/discover)、[版本规则](https://modelcontextprotocol.io/specification/2026-07-28/basic/versioning)、[HTTP](https://modelcontextprotocol.io/specification/2026-07-28/basic/transports/streamable-http)、[stdio](https://modelcontextprotocol.io/specification/2026-07-28/basic/transports/stdio)、[基础消息](https://modelcontextprotocol.io/specification/2026-07-28/basic) 与 [工具](https://modelcontextprotocol.io/specification/2026-07-28/server/tools)，并检查安装 SDK 的实际 Client、Transport 与 schema 声明。公开 SaaS 工具调用仍由15验收。

## 04 实现接入边界（2026-12-10）

- `${ENV_NAME}` / `${secret:NAME}` 仅做声明值替换，无 shell/default/嵌套语法；缺项和非法引用使对应声明不可接入。完整引用实现和 owner-scoped 加密 CRUD 在 desktop workspace MCP store/secret store，运行配置与 `displayConfig` 分离。
- workspace store `prepare(path?)` 负责可等待的凭据解密屏障；同步 `inspect` 只读缓存。路径省略是全局 owner，显式工作区是其 canonical runtime owner，两者绝不互相兜底。service startup/overview/trust/reconnect 等异步入口负责加载，taskTools 仍同步且不隐式放行未完成加载。
- `authMode` 的 static/OAuth 互斥校验已就位；实际 OAuth 仍属 07。06 应接管秘密变化时的失效/在途保护，详情见 06/07 票面 Comments。

## 独立审查修复后的 legacy 会话（2026-12-13）

- 本节替代13/14早期 Comments 中“每操作新初始化通道”的当前实现描述；那些文字保留为当时实施记录。当前 adapter 按 scoped manager 下每个服务器连接代次 + taskId/subagentId 保留 legacy stdio/HTTP 会话，同服务器内同一执行者串行、不同执行者独立；handler/HTTP auth fetch 每次绑定当前 operation/预算，idle/initialize 的无归属反向请求 decline。
- 主任务 `ToolExecutionContext.mcpSessionSignal` 与单次执行 signal 分开：正常消息完成保留跨消息状态，显式停止/取消/失败关闭。资源工具同样转发；子代理使用自身执行者寿命。manager/config/account 退役后不跨来源复用状态，每服务器连接代次64会话、该服务器每执行者64未结算操作，满额明确拒绝而不驱逐已有状态。
- `McpOperationOptions.dispatchSignal/canDispatch` 仅用于第一次 application dispatch 的 source fence；排队或 owned.initialize 期间退役，尚未发送的 call 明确 not-sent，已发送调用的结果与合法协议续接仍保留。OAuth 仅已验证首次401且无旧 state/response 的同一个 owner 对象引用获例外；后续普通 retire（含 entries 已空）推进 generation 撤销旧例外。不要把该信号合入整个 active budget，也不要将例外扩大为 operationId 字符串匹配或全局 ignoreAbort。
- 两轴原 finding、红绿、真实 stateful/AgentTask/认证/队列边界与协议固有限制见 [review.md](./review.md)。原 Standards/Spec 审查者均只读复核通过，实际执行证据与只读判断分别记录。
