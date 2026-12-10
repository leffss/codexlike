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
