# 07: OAuth 登录、发现与客户端注册

**What to build:** 用户点击登录或任务需要服务器时，经系统浏览器完成 OAuth 登录，并以对应范围的账号执行工具；注册配置不足时可在设置中补齐。

**Blocked by:** 04 环境变量引用与工作区私有凭据

**Status:** ready-for-agent

## Acceptance criteria

- [ ] 支持授权信息发现、服务端支持的客户端注册方式及需要预注册时的客户端配置入口；秘密加密保存，缺项显示具体说明。
- [ ] 使用系统浏览器、本机回调和符合规范的 PKCE/state 校验完成登录；错误、拒绝、取消及无效回调不会误完成其他登录。
- [ ] 不同工作区的同一 SaaS 分别授权；全局服务器账号按全局归属共享，工作区覆盖项不继承其账号。
- [ ] 授权凭据绑定对应服务器与授权方，地址或授权方改变不得沿用旧凭据；校验适用的授权方身份信息。
- [ ] 服务器自定义 Headers 不透传到授权端点或跨域目标，静态 Authorization 与 OAuth 互斥。
- [ ] 启动不自动打开浏览器或等待用户登录；任务需要时只暂停对应操作，等待用户时暂停该操作执行超时，始终可取消。
- [ ] 任务或对应子代理停止后登录不再恢复该操作；迟到回调不继续执行，临时回调资源得到清理。
- [ ] 用本地授权服务覆盖发现、注册、预注册、成功/拒绝/取消、两个工作区并发登录及任务调用，实跑相关 Electron E2E。

## Context

以[已确认规格](../spec.md)为设计依据，接入事实和既有约束见[共享探索笔记](../notes.md)。前序票完成后的衔接注意事项记录在本票 Comments。

## Validation

涉及的逻辑运行针对性自动测试；任何界面交互变更均先全仓 pnpm build，再实跑相关 Electron E2E。检查命令直接取退出码，不接吞退出码的管道。

## Comments

### 05 → 07 衔接（2026-12-10）

- HTTP 已由 `mcp/connection.ts` 先做现代 server/discover，再仅对400非现代错误回退 `createLegacyHttpTransport`。OAuth 需要覆盖这里的现代 fetch 与旧 SDK transport 两条路径，不能仅为 legacy-http 添加 authProvider 就声称全协议登录。
- 两条路径仍严格向精确 MCP endpoint 发送配置 Headers，拒绝重定向。认证发现/token/registration 应使用独立 fetch，不复用服务器静态 Headers。05 不实现401 challenge协调、token刷新或任何交互登录；07 应在 adapter 增加认证续接边界并保留网络不确定工具不重放规则。

### 04 → 07 衔接（2026-12-10）

- `McpServerConfig` / `McpServerInput` 新增 `authMode?: "static" | "oauth"`，全局配置加密存储保留该字段；HTTP 输入校验（包含保留密文 Header 的更新路径）拒绝 OAuth 与任何大小写的静态 Authorization 同时存在，stdio 拒绝 OAuth。未指定模式继续兼容原字面量 Headers。04 只提供配置互斥边界，尚未实现登录/发现/注册。
- 应用私有凭据经共用 `SafeStorageLike`（Windows CurrentUser DPAPI）写入 `mcp-secrets/<owner hash>.json`，全部加解密完成且原子 JSON 写入后才成功；失败不明文回退、损坏不覆盖、写失败保留旧值。`prepare(path?)` 必须 await；同步消费者只读已解密缓存。
- named-secret CRUD 为 `service.secretNames/setSecret/removeSecret`；只有显式保存输入携带秘密值，普通 IPC 仅返回名称和遮蔽声明。`inspect(workspace)` 只查该工作区，`resolveConfig(globalConfig)` 只查全局，不以任务工作区决定全局服务器账号，也不从工作区回退全局。OAuth token/client-secret 存储需另建服务及授权身份命名空间，不能作为可列出的普通 named secret 混入设置列表。
- `${ENV_NAME}` / `${secret:NAME}` 支持 command/args/url/env/headers 声明值；引用结果不能回写 `.mcp.json`。`displayConfig` 与运行 `config` 分开，diagnostic/schema/result 遮蔽通过 workspace store redactor；新 OAuth 交互错误也必须沿用安全边界，不能回传 token 或 client secret。
- 设置 UI testid：`mcp-secret-scope/name/value/save/row/edit/delete/owner`，密码输入保存后清空，更新不回填原值。`mcp-secrets.mjs` 是双工作区真实加密重启模板；04 凭据不可用/损坏/Windows 只读目标导致原子替换失败的公开 store/service 用例见 `mcp-secrets.test.ts`。

### 13 → 07 衔接（2026-12-11）

- `@codexlike/agent-core/node` 导出 `McpOperationBudget`；`McpOperationOptions.budget` 可传入同一逻辑操作预算。接口为 signal、remaining、pause()→一次性 resume()、dispose()；用单调时钟累计实际执行时间，嵌套人等候最后一次 resume 才重新计时，绝不按续接次数重置。外部提供者负责 dispose。
- OAuth 人等候须复用该 budget.pause()/resume()，不能另起完整 callTimeout。现代 wire 收到 budget 时只听其 signal、不另起会在人等候时继续走的固定定时器；发现/连接本身仍有有限超时。若登录发生在 ensureConnection 前，07 在逻辑操作入口创建预算并继续传入。保持 abort 即使停钟也有效。
- 13 只宣告 elicitation.form，不实现登录/敏感凭据收集；表单 schema/message 的明显凭据请求拒绝，普通答复单独落交互历史，不进入 QuestionAnswerSnapshot 或模型用户消息。07 认证发现/token fetch 不得复用静态服务器 Headers。

- 补充：外部提供 budget 在成功后不会被 adapter abort/dispose；legacy 用独立 human-wait abort controller 清理早到操作完成/关闭时遗留的反向请求，同时尊重 SDK reverse extra.signal。认证协调器可在成功后检查同一个 budget.signal 并自行 dispose。

### 06 → 07 衔接（2026-12-11）

- `createMcpService` 提供主进程 `onConfigurationInvalidated({scope, serverId, previous, next?})` 接缝；scope 为 `global` 或 canonical 工作区路径。配置、已解析秘密或信任撤回按服务器失效，回调在新配置可用前同步触发。OAuth 令牌/注册缓存须包含 scope、服务器及 URL/授权方身份；收到回调须撤销旧身份，不得按展示名共享账号。
- 当前 `McpServerConfig` 仅有 `authMode`，尚无 OAuth 授权方/客户端注册字段或令牌实现。07 新增身份字段必须经 validator 保留到 runtime config，使 `mcpConfigIdentity`/逐服务器批准摘要纳入这些字段；不要只放渲染层或旁路缓存，否则授权方变化无法触发失效。
- `McpManager.retire(serverId)` 同步阻止新操作并分配新代次；返回 Promise 表示旧逻辑操作排空。不要等 retire Promise 才连接替代配置，也不要因秘密更新 close 整个 manager。旧操作须固定其 lease 连接进行认证/信息征询续接，不得将旧 requestState 转发到新地址。
