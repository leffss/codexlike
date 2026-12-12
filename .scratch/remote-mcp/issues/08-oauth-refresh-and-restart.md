# 08: OAuth 刷新、退出与重启恢复

**What to build:** 用户登录后可持续使用服务，令牌到期时静默刷新；失效时明确提示重新授权，并能退出登录或在重启后安全恢复凭据。

**Blocked by:** 07 OAuth 登录、发现与客户端注册

**Status:** done

## Acceptance criteria

- [x] 访问/刷新令牌及需要持久化的客户端秘密加密保存；重启后可继续访问，不通过普通界面或日志泄露。
- [x] 同一授权的并发刷新协调执行，刷新结果按范围保存；不同工作区及授权方不互相覆盖。
- [x] 刷新失败或授权撤销仅影响对应操作和服务器，显示需要登录，不阻塞其他任务或启动就绪。
- [x] 提供退出登录和重新授权，清除对应本机凭据；旧刷新结果或迟到回调不能恢复已退出的账号。
- [x] 任务需要重新登录时暂停其操作超时并支持取消；任务/子代理停止及重启后不自动续跑未完成远端调用。
- [x] 认证续接与普通断线重放分开处理，不能因重复 401 形成无限刷新或重复有副作用的工具操作。
- [x] 用假令牌验证刷新、轮换、失效、并发、退出和强制退出后的凭据恢复；实跑相关 Electron E2E。

## Context

以[已确认规格](../spec.md)为设计依据，接入事实和既有约束见[共享探索笔记](../notes.md)。前序票完成后的衔接注意事项记录在本票 Comments。

## Validation

涉及的逻辑运行针对性自动测试；任何界面交互变更均先全仓 pnpm build，再实跑相关 Electron E2E。检查命令直接取退出码，不接吞退出码的管道。

## Comments

### 07 → 08 衔接（2026-12-11）

- `createMcpOAuth`（agent-core/node）是宿主认证协调边界；`createMcpOAuthVault`（desktop）是独立 `mcp-oauth/<opaque hash>.json` 加密命名空间，不能混入 named-secret CRUD。身份按配置所属 scope + server id + 精确 MCP URL + 精确 issuer 绑定；另一个加密选择记录保留客户端配置/当前 issuer。`Identity` 保留 SDK issuer、client、tokens、grantedScope、obtainedAt、resourceMetadataUrl。写入必须保持 vault 串行和原子替换，不能明文降级。
- 07 为登录保存客户端与令牌，但新进程的 `remembered` 集合为空：启动只显示需要登录，不打开浏览器、不复活未完成调用。08 在同一协调器扩展有效期、单飞刷新、轮换、退出、重新授权和经验证的重启恢复；不要在 service/UI 再包一个通用重试环。
- `httpFetch(scope, config, operation)` 供现代 HTTP 与旧协议独立操作通道共用。它把静态 Headers 留在精确 MCP endpoint，认证发现/注册/token 使用独立 fetch、HTTPS/无用户信息/禁止重定向。只对明确 401 或带 insufficient_scope 的 403 做一次认证续接；网络异常直接上抛。08 可在此边界先尝试刷新，重复 401 必须有界。
- `invalidate/cancel` 同步递增身份代次、取消待办回调并撤销本进程可用令牌；配置变化回调须在替换身份前调用。退出还需持久化清除对应选择和 issuer 身份记录，并对刷新/写盘加入同一代次约束，迟到结果不能恢复账号。
- `onIdentityReplaced` 是认证 → manager 的反向通知；显式设置登录/客户端配置经 `replaceIdentity` 同步通知宿主退役对应 manager 代次，使旧监听/重试不能跟随新账号。08 退出/重新授权复用 `replaceIdentity`；任务所属 401 续接不发该事件。06 配置 → OAuth 的 `invalidate` 不发反向事件，避免递归。
- 任务 401 当前仍可进入交互授权，未发反向事件不等于已证明账号相同；08 需要决定刷新、重新授权与账号替换的分类，组合验证 11 watcher 和 09 外层只读重试，以及已有 requestState 的续接，禁止旧操作跨新账号。07 的任务 401 验证覆盖首次未执行工具的认证续接，不能代替该组合验收。
- `McpOAuthStorage.write` 接受 `assertCurrent`：vault 在异步加解密完成后、同步原子替换前重新校验 owner/代次。新增刷新保存也必须传相同防护，不能只在调用 write 前检查一次。公开 vault 测试已覆盖「加密开始后停止 owner」保留旧令牌。
- `McpOperationBudget` 在 manager 的逻辑操作入口创建/接收，发现、登录、旧协议独立 initialize 和后续请求共用。人等候用 pause/resume，SDK 内部固定计时器在人等候路径已改由 budget.signal 控制；不要重新给完整 callTimeout。任务/子代理的表单 consent 通过 requestMcpElicitation 仅由人回答，真实浏览器回调与停止信号竞争，晚到回调不会继续执行。
- 设置 testid：mcp-form-auth-mode、mcp-oauth-login/cancel/configure、mcp-oauth-issuer/clientId/clientSecret/metadataUrl/redirectUri/save。配置仅输入/加密保存，秘密保存后清空、不回填。`oauth.redact` 记录历史 token/client secret/code/verifier，service 在 view、schema、人机交互和工具结果边界脱敏；08 新令牌也须加入该记录。
- `mcp-oauth.mjs` 同时实跑新旧 HTTP：DCR、预注册、拒绝/取消、任务调用、主任务/子代理停止、迟到回调、双工作区并发。默认捕获本地浏览器 URL；`MCP_OAUTH_REAL_BROWSER=1` 额外走真实 Windows 系统浏览器（已实测完成本地授权回调）。不依赖个人账号，不替代真实 SaaS 验收。

### 08 实施与验证记录（2026-12-12；已完成）

- 刷新由 `createMcpOAuth.authorization/httpFetch` 协调：有效期前 30 秒主动刷新，明确 401 最多一次 refresh/retry；刷新令牌轮换原子保存，响应未带新 refresh token 时保留原值。相同授权/旧 access token 共享刷新结果，不同 scope/server/精确 URL/issuer 不共享身份。
- 共享刷新使用独立、有界的网络生命周期；每个等待者仍听自己的 signal/剩余 operation budget。停止一个任务不取消另一个合法等待者；logout/configure/config invalidation 同步提高 OAuth 代次并取消全部旧刷新，异步加解密后的原子写前仍检查代次。
- 启动只恢复带 `authorized: true` 且 runtime material 配置指纹匹配的完整选择身份，重新发现并验证 resource/issuer 后才发送凭据；配置替换或中断的部分保存不视为完成授权。登录先保存无授权的 issuer 索引，再保存秘密记录，最后标记完整授权，避免中断后出现 logout 无法发现的孤立秘密。
- 选择记录只保存认证材料的 SHA-256 指纹（精确 URL、authMode、排序后的 runtime Header 名和值），不保存 Header 明文；显示名和能力偏好不在指纹中。普通键顺序变化保留有效恢复，同 URL 下租户 Header 或 `${secret:NAME}` 解析值变化则重启需要重新登录。
- 退出先 `replaceIdentity`，持久化无秘密 loggedOut intent 并保留清理索引，再对当前 scope/server/URL 的所有已记 issuer 身份与选择记录加密原子覆写无秘密 tombstone，实际清除 access/refresh/client/clientConfig secret；不保留预注册客户端秘密。界面新增 `mcp-oauth-logout`，登录按钮明确为“登录 / 重新授权”。
- 静默刷新保持 manager 代次；交互重新授权按可能换账号处理，经 `onIdentityReplaced` 退役旧 manager。无旧 requestState/inputResponses、明确被认证拒绝且尚未执行的请求可仅为该 owner 接受新账号代次；由此次合法续接新产生的 state 可继续。已执行操作的旧 state、其他 owner、外层读取重试不能跟随新账号，legacy reverse response 也不能因 401 改换账号。
- `onAuthorizationReady` 仅在完整保存且 guard 成功后通知对应范围宿主做有限非交互发现，建立新代次工具库存，不续跑旧操作/订阅。授权交换等待中 logout 的 service 用例证明迟到 ready 不恢复连接或工具，另一服务器继续可用。
- 合流最新 integration `3645242b5872a7513df4c59ec32d161fc96ebb2e`（含 06/09/10/11）后，针对性 core OAuth/HTTP/form/live-generation/manager 组合 111 用例、desktop OAuth/resources/live-switch/live-resources 组合 41 用例均退出 0。OAuth 专项为 core 36、desktop service 12 条，含上述恢复/退出竞争、旧 metadata 迟到、新账号合法 form MRTR、旧 state 禁止换账号、双协议资源外层读取重试/订阅/补全账号代次组合。
- 最新 material 指纹及集成代码先全仓 `pnpm build` 退出 0，再实跑 `pnpm --filter @codexlike/desktop run test:e2e:mcp-oauth`，modern/legacy 两条完整 Electron 场景均退出 0：DCR/预注册、拒绝取消、主任务和子代理停止、双工作区并发、静默刷新轮换、真实进程强杀后恢复加密凭据且不重放在途调用、UI 退出及重连不打开浏览器。常规回归捕获本地浏览器 URL 后由测试服务完成授权，不把本地假账号覆盖写成真实 SaaS 证明。
- 功能提交 `54be86cca548fc8bb23ab83919971c89c1b4b5ef` 经正常 pre-commit 完整退出 0：ADR、E2E locator/scripts、lint（0 errors / 10 既有 warnings）、lint-staged、全仓 typecheck、core 1124 passed + 1 既有 skipped、desktop 910 passed + 1 既有 skipped、UI 1010 passed，以及最终 desktop/UI build 均通过；没有 hook bypass。
- 保留失败与复验事实：一次新增测试回调的 TS content 联合类型推断失败已用明确返回类型修正，未改变运行断言。此前一轮完整 desktop 检查仅既有 legacy live-resources 超过 5 秒；原断言多轮窄复验及相关 41 用例子集均通过。临时计时观测到测试 peer 创建耗 3529ms、关闭仅约 4ms，另一次安全端口分配从 7797 试到 10087 共 1751 次、耗 1121ms；探针全部移除，原 fixture、安全端口策略、断言与超时均未修改。最终正常完整钩子已通过，端口分配公共夹具的确定性优化由 14 后续统一处理。
