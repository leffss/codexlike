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
